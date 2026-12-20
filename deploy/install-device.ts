#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTarGz, buildZip } from './archive';

const rootDir = join(import.meta.dir, '..');
const backendDir = join(rootDir, 'backend');
const webappDir = join(rootDir, 'webapp');
const distDir = join(webappDir, 'dist');
const target = 'aarch64-unknown-linux-musl';

const usage = `Usage: bun deploy/install-device.ts [options]
  --host <hostname>      Device hostname/IP (default: SUPERBIRD_HOST or bridgething.local)
  --device <MAC>         Pin obd2d to a specific OBD-II Bluetooth MAC
  --transport <mode>     auto | ble | rfcomm (default: auto)
  --mock                 Start obd2d in desk-test --mock mode on device
  --build-only           Cross-compile & bundle artifacts locally without SSH
  --skip-build           Reuse the existing ARM64 binary and webapp/dist
  --no-activate          Do not switch the Car Thing screen to the OBD-II app
  -h, --help             Show this help`;

type Options = {
  host: string;
  device: string;
  transport: 'auto' | 'ble' | 'rfcomm';
  mock: boolean;
  buildOnly: boolean;
  skipBuild: boolean;
  activate: boolean;
  help: boolean;
};

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    host: process.env.SUPERBIRD_HOST ?? 'bridgething.local',
    device: '',
    transport: 'auto',
    mock: false,
    buildOnly: false,
    skipBuild: false,
    activate: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const arg = argv[++i]?.trim();
      if (!arg || arg.startsWith('-')) throw new Error(`Missing value for ${flag}`);
      return arg;
    };
    switch (flag) {
      case '--host': options.host = value(); break;
      case '--device':
        options.device = value();
        if (!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(options.device)) {
          throw new Error('Invalid --device MAC; expected AA:BB:CC:DD:EE:FF');
        }
        break;
      case '--transport': {
        const mode = value();
        if (mode !== 'auto' && mode !== 'ble' && mode !== 'rfcomm') {
          throw new Error(`Invalid --transport: ${mode}; expected auto, ble or rfcomm`);
        }
        options.transport = mode;
        break;
      }
      case '--mock': options.mock = true; break;
      case '--build-only': options.buildOnly = true; break;
      case '--skip-build': options.skipBuild = true; break;
      case '--no-activate': options.activate = false; break;
      case '-h':
      case '--help': options.help = true; return options;
      default: throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

export function buildSshArgs(host: string, platform: NodeJS.Platform = process.platform): string[] {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  return [
    '-o', 'AddressFamily=inet',
    '-o', `UserKnownHostsFile=${nullDevice}`,
    '-o', 'StrictHostKeyChecking=no',
    '-o', `GlobalKnownHostsFile=${nullDevice}`,
    '-o', 'ConnectTimeout=6',
    '-o', 'LogLevel=ERROR',
    `root@${host}`,
  ];
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function bundleDirName(manifestId: string): string {
  const dir = typeof manifestId === 'string' ? manifestId.replace(/-/g, '').toLowerCase() : '';
  // The directory is interpolated into remote shell commands, including rm -rf.
  if (!/^[a-z0-9]+$/.test(dir)) throw new Error('Invalid webapp manifest id');
  return dir;
}

function preflight({ buildOnly, skipBuild }: Options) {
  function requireTool(tool: string, win32: string, darwin: string, linux: string) {
    if (Bun.which(tool)) return;
    const hint = process.platform === 'win32' ? win32 : process.platform === 'darwin' ? darwin : linux;
    throw new Error(`${tool} not found. ${hint}`);
  }

  requireTool('bun', 'winget install Oven-sh.Bun', 'brew install oven-sh/bun/bun',
    'Install Bun with your package manager or see https://bun.sh');
  if (!buildOnly) {
    requireTool('ssh', 'Enable OpenSSH Client in Windows Optional Features.', 'brew install openssh',
      'Install the OpenSSH client with your package manager (e.g. sudo apt install openssh-client).');
  }
  if (skipBuild) return;

  for (const tool of ['cargo', 'rustup']) {
    requireTool(tool, 'winget install Rustlang.Rustup', 'brew install rustup && rustup-init',
      'Install rustup with your package manager or see https://rustup.rs');
  }
  requireTool('zig', 'winget install zig.zig', 'brew install zig', 'Install zig with your package manager.');
  if (!Bun.spawnSync(['cargo', 'zigbuild', '--help'], {
    cwd: backendDir, stdout: 'ignore', stderr: 'ignore',
  }).success) {
    throw new Error('cargo zigbuild not found. Run: cargo install --locked cargo-zigbuild');
  }
  const targets = Bun.spawnSync(['rustup', 'target', 'list', '--installed'], { cwd: backendDir });
  if (!targets.success || !targets.stdout.toString().split(/\s+/).includes(target)) {
    throw new Error(`Missing Rust target. Run: rustup target add ${target}`);
  }
}

type RunOptions = { cwd?: string; input?: string | Uint8Array; allowFailure?: boolean };

function run(cmd: string[], { cwd = rootDir, input, allowFailure = false }: RunOptions = {}): boolean {
  const result = Bun.spawnSync(cmd, {
    cwd,
    stdin: typeof input === 'string' ? Buffer.from(normalizeLf(input)) : input ?? 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (!result.success && !allowFailure) throw new Error(`${cmd[0]} failed (exit ${result.exitCode})`);
  return result.success;
}

function installScript({ transport, mock, device }: Options): string {
  const args = ['--transport', transport];
  if (mock) args.push('--mock');
  if (device) args.push('--device', device);
  const extraArgs = args.join(' ').replace(/'/g, "'\\''");

  return String.raw`set -euo pipefail
chmod +x /var/lib/obd2d/obd2d.new
mv /var/lib/obd2d/obd2d.new /var/lib/obd2d/obd2d
printf 'OBD2D_EXTRA_ARGS="%s"\n' '${extraArgs}' > /var/lib/obd2d/obd2d.env

# Remountable ext4 production image, or runtime unit + boot hook on immutable squashfs.
if mount -o remount,rw / 2>/dev/null; then
  cp /var/lib/obd2d/obd2d.service /etc/systemd/system/obd2d.service
  systemctl daemon-reload
  systemctl enable obd2d.service
  mount -o remount,ro / || true
  echo "Installed persistent /etc/systemd/system/obd2d.service"
else
  cp /var/lib/obd2d/obd2d.service /run/systemd/system/obd2d.service
  systemctl daemon-reload
  if [ -d /opt/bridgething ] && ! grep -q 'obd2d.service' /opt/bridgething/kiosk-env 2>/dev/null; then
    cat >> /opt/bridgething/kiosk-env <<'HOOK'
# Auto-start obd2d sidecar on immutable squashfs dev images
if [ -x /var/lib/obd2d/obd2d ] && ! systemctl is-active --quiet obd2d.service; then
  cp /var/lib/obd2d/obd2d.service /run/systemd/system/obd2d.service 2>/dev/null || true
  systemctl daemon-reload 2>/dev/null || true
  systemctl start obd2d.service 2>/dev/null || true
fi
HOOK
  fi
  echo "Installed runtime obd2d.service + /opt/bridgething/kiosk-env boot hook"
fi

systemctl restart obd2d.service
sleep 1
systemctl is-active obd2d.service
`;
}

function verificationScript(dir: string): string {
  return String.raw`set -euo pipefail
printf '    obd2d.env: '
cat /var/lib/obd2d/obd2d.env
printf '    webapp js: '
ls /var/bridgething/webapps/${dir}/assets/index-*.js
printf '    health:    '
if command -v curl >/dev/null 2>&1; then
  curl -fsS http://127.0.0.1:8895/health
elif command -v wget >/dev/null 2>&1; then
  wget -qO- http://127.0.0.1:8895/health
elif command -v nc >/dev/null 2>&1; then
  printf 'GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n' | nc 127.0.0.1 8895 | tail -n 1
else
  systemctl is-active obd2d.service
fi
echo
`;
}

function main(options: Options) {
  if (options.help) {
    console.log(usage);
    return;
  }
  preflight(options);
  const { host, skipBuild } = options;
  console.log(`==> [1/4] ${skipBuild ? 'Reusing' : 'Cross-compiling'} obd2d for ARM64 Linux (${target})...`);
  if (!skipBuild) {
    run(['cargo', 'zigbuild', '--release', '--target', target], { cwd: backendDir });
  }
  const binary = join(backendDir, 'target', target, 'release', 'obd2d');
  if (!existsSync(binary)) throw new Error(`Missing ${binary}. Run without --skip-build to build it.`);

  console.log(`==> [2/4] ${skipBuild ? 'Reusing' : 'Building'} BridgeThing webapp bundle...`);
  if (!skipBuild) {
    if (!run(['bun', 'install', '--frozen-lockfile'], { cwd: webappDir, allowFailure: true })) {
      run(['bun', 'install'], { cwd: webappDir });
    }
    run(['bun', 'run', 'typecheck'], { cwd: webappDir });
    run(['bun', 'run', 'build'], { cwd: webappDir });
  }
  const manifestPath = join(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`Missing ${manifestPath}. Run without --skip-build to build it.`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const dir = bundleDirName(manifest.id);
  const artifacts = join(import.meta.dir, 'artifacts');
  const zipOut = join(artifacts, 'obd2-telemetry-webapp.zip');
  const binaryOut = join(artifacts, 'obd2d-aarch64-linux-musl');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(zipOut, buildZip(distDir));
  copyFileSync(binary, binaryOut);
  console.log(`    Webapp ID:  ${manifest.id} (dir: ${dir})`);
  console.log(`    Zip bundle: ${zipOut}`);
  console.log(`    Daemon bin: ${binaryOut}`);
  if (options.buildOnly) {
    console.log('==> --build-only complete.');
    return;
  }

  console.log(`==> [3/4] Installing obd2d daemon & webapp to root@${host}...`);
  const sshArgs = buildSshArgs(host);
  const ssh = (command: string, input?: string | Uint8Array) =>
    run(['ssh', ...sshArgs, command], { input });

  ssh('mkdir -p /var/lib/obd2d /var/bridgething/webapps');
  ssh('cat > /var/lib/obd2d/obd2d.new', readFileSync(binaryOut));
  ssh('cat > /var/lib/obd2d/obd2d.service', readFileSync(join(import.meta.dir, 'obd2d.service'), 'utf8'));
  ssh('bash -s', installScript(options));

  const staged = `.push.${dir}`;
  const old = `.old.${dir}`;
  ssh([
    'set -e',
    'cd /var/bridgething/webapps',
    `rm -rf ${staged} ${old}`,
    `mkdir -p ${staged}`,
    `tar -xzf - -C ${staged}`,
    `if [ -d ${dir} ]; then mv ${dir} ${old}; fi`,
    `if ! mv ${staged} ${dir}; then [ ! -d ${old} ] || mv ${old} ${dir}; exit 1; fi`,
    `rm -rf ${old}`,
  ].join('; '), buildTarGz(distDir));

  console.log('==> [4/4] Verifying obd2d health and deployed bundle...');
  ssh('bash -s', verificationScript(dir));
  if (options.activate && !run(['bun', 'deploy/activate-webapp.ts', host, manifest.id], { allowFailure: true })) {
    console.warn("Note: Could not auto-activate over port 8891; open 'OBD-II Telemetry' from the Car Thing launcher.");
    if (process.platform === 'win32') {
      console.warn('Windows Firewall: set the USB Ethernet network to Private and allow TCP port 8891.');
    }
  }
  console.log(`==> Done! OBD-II Telemetry is installed on ${host}.`);
}

if (import.meta.main) {
  try {
    main(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
