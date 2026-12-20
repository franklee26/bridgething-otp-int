import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { buildTarGz, buildZip, collectFiles } from './archive';
import { buildSshArgs, bundleDirName, normalizeLf, parseArgs } from './install-device';

const workspace = join(relative(process.cwd(), import.meta.dir), 'artifacts', `test-${process.pid}`);
const dist = join(workspace, 'dist');
const files: [string, Buffer][] = [
  ['manifest.json', Buffer.from('{"id":"ABCD-1234"}')],
  [`assets/${'a'.repeat(98)}/index-long.js`, Buffer.alloc(512, 0x99)],
  ['assets/index-abc.js', Buffer.from([0, 1, 13, 10, 255, 128])],
  ['empty', Buffer.alloc(0)],
];
const paths = files.map(([path]) => path).sort();

beforeAll(() => {
  for (const [path, data] of files) {
    const file = join(dist, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  writeFileSync(join(dist, 'assets', '.DS_Store'), 'junk');
  writeFileSync(join(dist, 'Thumbs.db'), 'junk');
});

afterAll(() => rmSync(workspace, { recursive: true, force: true }));

test('bundles have sorted POSIX paths, ignore OS junk, and are independent of file timestamps', () => {
  expect(collectFiles(dist).map(file => file.relPath)).toEqual(paths);
  const zip = buildZip(dist);
  const tar = buildTarGz(dist);
  utimesSync(join(dist, 'manifest.json'), 0, 0);
  expect(buildZip(dist)).toEqual(zip);
  expect(buildTarGz(dist)).toEqual(tar);
});

test.skipIf(process.platform === 'win32' && !Bun.which('unzip'))('ZIP passes unzip -t and extracts byte-for-byte', () => {
  const archive = join(workspace, 'webapp.zip');
  const out = join(workspace, 'unzipped');
  writeFileSync(archive, buildZip(dist));
  execFileSync('unzip', ['-t', archive]);
  expect(execFileSync('unzip', ['-Z1', archive]).toString().trim().split(/\r?\n/)).toEqual(paths);
  execFileSync('unzip', ['-q', archive, '-d', out]);
  for (const [path, data] of files) expect(readFileSync(join(out, path))).toEqual(data);
});

test.skipIf(process.platform === 'win32' && !Bun.which('tar'))('USTAR round-trips long paths, bytes and 0644 permissions', () => {
  const archive = join(workspace, 'webapp.tar.gz');
  const out = join(workspace, 'untarred');
  mkdirSync(out);
  writeFileSync(archive, buildTarGz(dist));
  expect(execFileSync('tar', ['-tzf', archive]).toString().trim().split(/\r?\n/)).toEqual(paths);
  execFileSync('tar', ['-xzf', archive, '-C', out]);
  for (const [path, data] of files) {
    const file = join(out, path);
    expect(readFileSync(file)).toEqual(data);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o644);
  }
});

test('SSH uses the platform null device for both known-hosts files', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const args = buildSshArgs('bridgething.local', platform);
    const device = platform === 'win32' ? 'NUL' : '/dev/null';
    expect(args).toContain(`UserKnownHostsFile=${device}`);
    expect(args).toContain(`GlobalKnownHostsFile=${device}`);
    expect(args.at(-1)).toBe('root@bridgething.local');
  }
});

test('service and script text normalizes CRLF and bare CR without changing LF', () => {
  expect(normalizeLf('a\r\nb\rc\n')).toBe('a\nb\nc\n');
});

test('manifest IDs produce safe BridgeThing directory names', () => {
  expect(bundleDirName('ABCD-ef-1234')).toBe('abcdef1234');
  expect(() => bundleDirName('../bad')).toThrow();
  expect(() => bundleDirName('---')).toThrow();
});

test('installer parses defaults, flags and trimmed MAC addresses', () => {
  expect(parseArgs([])).toMatchObject({
    host: process.env.SUPERBIRD_HOST ?? 'bridgething.local', transport: 'auto', activate: true,
  });
  expect(parseArgs([
    '--host', '10.42.1.2', '--device', ' AA:BB:CC:DD:EE:FF ', '--transport', 'rfcomm',
    '--mock', '--build-only', '--skip-build', '--no-activate',
  ])).toMatchObject({
    host: '10.42.1.2', device: 'AA:BB:CC:DD:EE:FF', transport: 'rfcomm',
    mock: true, buildOnly: true, skipBuild: true, activate: false,
  });
  expect(parseArgs(['--transport', 'ble']).transport).toBe('ble');
  expect(parseArgs(['-h']).help).toBe(true);
  expect(parseArgs(['--help']).help).toBe(true);
});

test('installer rejects invalid transport, MAC, missing values and unknown flags', () => {
  expect(() => parseArgs(['--transport', 'wifi'])).toThrow('--transport');
  expect(() => parseArgs(['--device', "AA:BB:CC:DD:EE:FF'"])).toThrow('--device');
  expect(() => parseArgs(['--host', '--mock'])).toThrow('--host');
  expect(() => parseArgs(['--unknown'])).toThrow('--unknown');
});
