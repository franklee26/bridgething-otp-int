import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

type ArchiveFile = { relPath: string; data: Uint8Array };
const junk = new Set(['.DS_Store', '__MACOSX', 'Thumbs.db', 'desktop.ini']);

export function collectFiles(rootDir: string): ArchiveFile[] {
  const files: ArchiveFile[] = [];

  function walk(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (junk.has(entry.name) || entry.name.startsWith('._')) continue;
      const path = join(dir, entry.name);
      const relPath = prefix + entry.name.replace(/\\/g, '/');
      if (relPath.startsWith('/') || relPath.split('/').includes('..')) {
        throw new Error(`Invalid archive path: ${relPath}`);
      }
      if (entry.isDirectory()) walk(path, `${relPath}/`);
      else if (entry.isFile()) files.push({ relPath, data: readFileSync(path) });
    }
  }

  walk(rootDir, '');
  return files.sort((a, b) => a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
}

export function buildZip(rootDir: string): Uint8Array {
  const files = collectFiles(rootDir);
  const entries: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  let directorySize = 0;

  for (const { relPath, data } of files) {
    const name = Buffer.from(relPath);
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // DEFLATE
    local.writeUInt16LE(0x0021, 12); // 1980-01-01 00:00:00
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    local.copy(central, 6, 4); // Shared fields: version needed through extra field length
    central.writeUInt16LE(0o100644, 40);
    central.writeUInt32LE(offset, 42);

    entries.push(local, name, packed);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
    directorySize += central.length + name.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

function tarHeader(relPath: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  const path = Buffer.from(relPath);
  if (path.length <= 100) {
    path.copy(header);
  } else {
    // USTAR allows a 155-byte prefix and 100-byte name, split at a slash.
    const slash = path.lastIndexOf(0x2f, 155);
    if (slash < 1 || path.length - slash - 1 > 100) {
      throw new Error(`Path too long for USTAR: ${relPath}`);
    }
    path.copy(header, 345, 0, slash);
    path.copy(header, 0, slash + 1);
  }

  function octal(offset: number, width: number, value: number) {
    header.write(value.toString(8).padStart(width - 1, '0'), offset);
  }
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  header.fill(0x20, 148, 156); // Treat the checksum field as spaces while summing.
  header.write('0', 156);
  header.write('ustar', 257);
  header.write('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return header;
}

export function buildTarGz(rootDir: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const { relPath, data } of collectFiles(rootDir)) {
    chunks.push(tarHeader(relPath, data.length), data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  const archive = gzipSync(Buffer.concat(chunks));
  archive[9] = 255; // Don't encode the builder's OS.
  return archive;
}
