import { createHash } from 'node:crypto';
import { createInflateRaw } from 'node:zlib';

import { ImportError } from './types.ts';

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  directory: boolean;
}

const EOCD_SIG = 0x06054b50;
const EOCD64_SIG = 0x06064b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function u64(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x100000000 + lo;
}

function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) {
    return new TextDecoder('utf-8').decode(bytes);
  }
  try {
    return new TextDecoder('ibm437').decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

export function assertSafeEntryName(name: string): void {
  let hasControlChar = false;
  for (const ch of name) {
    if ((ch.codePointAt(0) ?? 0) <= 0x1f) {
      hasControlChar = true;
      break;
    }
  }
  if (name.length === 0 || hasControlChar) {
    throw new ImportError('UNSAFE_ARCHIVE_PATH', 'Archive contains an entry with an invalid name');
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) {
    throw new ImportError('UNSAFE_ARCHIVE_PATH', `Archive entry "${name}" uses an absolute path`);
  }
  const parts = name.split(/[\\/]+/);
  if (parts.some((part) => part === '..')) {
    throw new ImportError('UNSAFE_ARCHIVE_PATH', `Archive entry "${name}" contains a parent directory reference`);
  }
}

function assertSafeEntryType(externalAttributes: number, name: string): void {
  const mode = (externalAttributes >>> 16) & 0xffff;
  if (mode === 0) return;
  const kind = mode & 0o170000;
  if (kind === 0o120000) {
    throw new ImportError('UNSAFE_ARCHIVE_PATH', `Archive entry "${name}" is a symbolic link`);
  }
  if (kind === 0o100000 || kind === 0o040000 || kind === 0) return;
  throw new ImportError('UNSAFE_ARCHIVE_PATH', `Archive entry "${name}" has an unsupported file type`);
}

interface EndOfCentralDirectory {
  entryCount: number;
  centralOffset: number;
}

function findEndOfCentralDirectory(view: DataView, length: number): number {
  const window = Math.min(length, 22 + 0xffff);
  const start = length - window;
  for (let pos = length - 22; pos >= start; pos -= 1) {
    if (u32(view, pos) !== EOCD_SIG) continue;
    const commentLength = u16(view, pos + 20);
    if (pos + 22 + commentLength === length) return pos;
  }
  throw new ImportError('VALIDATION_ERROR', 'File is not a valid ZIP archive');
}

function readEndOfCentralDirectory(
  view: DataView,
  length: number,
  eocdOffset: number,
): EndOfCentralDirectory {
  let entryCount = u16(view, eocdOffset + 10);
  let centralOffset = u32(view, eocdOffset + 16);
  const centralSize = u32(view, eocdOffset + 12);
  const needsZip64 =
    entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff;
  if (!needsZip64) {
    return { entryCount, centralOffset };
  }
  const locatorOffset = eocdOffset - 20;
  if (locatorOffset < 0 || u32(view, locatorOffset) !== EOCD64_LOCATOR_SIG) {
    throw new ImportError('VALIDATION_ERROR', 'ZIP64 archive is missing its end record');
  }
  const zip64Offset = u64(view, locatorOffset + 8);
  if (zip64Offset + 56 > length || u32(view, zip64Offset) !== EOCD64_SIG) {
    throw new ImportError('VALIDATION_ERROR', 'ZIP64 archive is missing its end record');
  }
  entryCount = Number(u64(view, zip64Offset + 32));
  centralOffset = Number(u64(view, zip64Offset + 48));
  return { entryCount, centralOffset };
}

interface Zip64Needs {
  uncompressedSize: boolean;
  compressedSize: boolean;
  localHeaderOffset: boolean;
}

function readZip64Extra(extra: Uint8Array, needs: Zip64Needs): {
  uncompressedSize?: number;
  compressedSize?: number;
  localHeaderOffset?: number;
} {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number } = {};
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = u16(view, pos);
    const size = u16(view, pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (id === ZIP64_EXTRA_ID) {
      let p = pos;
      const end = pos + size;
      const take = (): number => {
        const v = u64(view, p);
        p += 8;
        return v;
      };
      if (needs.uncompressedSize && p + 8 <= end) out.uncompressedSize = take();
      if (needs.compressedSize && p + 8 <= end) out.compressedSize = take();
      if (needs.localHeaderOffset && p + 8 <= end) out.localHeaderOffset = take();
      return out;
    }
    pos += size;
  }
  return out;
}

export function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  if (bytes.length < 22) {
    throw new ImportError('VALIDATION_ERROR', 'File is not a valid ZIP archive');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view, bytes.length);
  const diskNumber = u16(view, eocdOffset + 4);
  const cdDisk = u16(view, eocdOffset + 6);
  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new ImportError('VALIDATION_ERROR', 'Multi-disk ZIP archives are not supported');
  }
  const { entryCount, centralOffset } = readEndOfCentralDirectory(view, bytes.length, eocdOffset);
  const entries: ZipEntry[] = [];
  let pos = centralOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > bytes.length || u32(view, pos) !== CENTRAL_SIG) {
      throw new ImportError('VALIDATION_ERROR', 'Corrupt ZIP central directory');
    }
    const flags = u16(view, pos + 8);
    const method = u16(view, pos + 10);
    const crc = u32(view, pos + 16);
    let compressedSize = u32(view, pos + 20);
    let uncompressedSize = u32(view, pos + 24);
    const nameLength = u16(view, pos + 28);
    const extraLength = u16(view, pos + 30);
    const commentLength = u16(view, pos + 32);
    const diskStart = u16(view, pos + 34);
    const externalAttributes = u32(view, pos + 38);
    let localHeaderOffset = u32(view, pos + 42);
    if (diskStart !== 0 && diskStart !== 0xffff) {
      throw new ImportError('VALIDATION_ERROR', 'Multi-disk ZIP archives are not supported');
    }
    const nameStart = pos + 46;
    if (nameStart + nameLength + extraLength + commentLength > bytes.length) {
      throw new ImportError('VALIDATION_ERROR', 'Corrupt ZIP central directory');
    }
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    const extraBytes = bytes.subarray(nameStart + nameLength, nameStart + nameLength + extraLength);
    const extra = readZip64Extra(extraBytes, {
      uncompressedSize: uncompressedSize === 0xffffffff,
      compressedSize: compressedSize === 0xffffffff,
      localHeaderOffset: localHeaderOffset === 0xffffffff,
    });
    if (uncompressedSize === 0xffffffff) {
      if (extra.uncompressedSize === undefined) {
        throw new ImportError('VALIDATION_ERROR', 'Corrupt ZIP64 entry sizes');
      }
      uncompressedSize = extra.uncompressedSize;
    }
    if (compressedSize === 0xffffffff) {
      if (extra.compressedSize === undefined) {
        throw new ImportError('VALIDATION_ERROR', 'Corrupt ZIP64 entry sizes');
      }
      compressedSize = extra.compressedSize;
    }
    if (localHeaderOffset === 0xffffffff) {
      if (extra.localHeaderOffset === undefined) {
        throw new ImportError('VALIDATION_ERROR', 'Corrupt ZIP64 entry sizes');
      }
      localHeaderOffset = extra.localHeaderOffset;
    }
    const name = decodeName(nameBytes, (flags & 0x800) !== 0);
    assertSafeEntryName(name);
    assertSafeEntryType(externalAttributes, name);
    entries.push({
      name,
      method,
      flags,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      directory: name.endsWith('/'),
    });
    pos = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}

function entryDataRange(bytes: Uint8Array, entry: ZipEntry): { offset: number; length: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = entry.localHeaderOffset;
  if (base + 30 > bytes.length || u32(view, base) !== LOCAL_SIG) {
    throw new ImportError('VALIDATION_ERROR', `Corrupt ZIP local header for "${entry.name}"`);
  }
  const nameLength = u16(view, base + 26);
  const extraLength = u16(view, base + 28);
  const offset = base + 30 + nameLength + extraLength;
  if (offset + entry.compressedSize > bytes.length) {
    throw new ImportError('VALIDATION_ERROR', `Truncated ZIP entry "${entry.name}"`);
  }
  return { offset, length: entry.compressedSize };
}

async function* inflateChunks(compressed: Uint8Array): AsyncGenerator<Uint8Array, void, unknown> {
  const chunks: Uint8Array[] = [];
  let notify: (() => void) | null = null;
  let ended = false;
  let failure: Error | null = null;
  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  const inf = createInflateRaw();
  inf.on('data', (chunk: Buffer) => {
    chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    wake();
  });
  inf.on('error', (err: Error) => {
    failure = err;
    ended = true;
    wake();
  });
  inf.on('end', () => {
    ended = true;
    wake();
  });
  inf.end(compressed);
  try {
    for (;;) {
      if (chunks.length > 0) {
        const chunk = chunks.shift();
        if (chunk) yield chunk;
        continue;
      }
      if (failure) throw failure;
      if (ended) return;
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  } finally {
    inf.destroy();
  }
}

export interface DecompressionBudget {
  remaining: number;
}

export async function* streamEntry(
  bytes: Uint8Array,
  entry: ZipEntry,
  budget?: DecompressionBudget,
): AsyncGenerator<Uint8Array, void, unknown> {
  if ((entry.flags & 0x1) !== 0) {
    throw new ImportError('VALIDATION_ERROR', `ZIP entry "${entry.name}" is encrypted`);
  }
  const { offset, length } = entryDataRange(bytes, entry);
  const compressed = bytes.subarray(offset, offset + length);
  let produced = 0;
  let crc = 0xffffffff;
  const count = (chunk: Uint8Array): void => {
    produced += chunk.length;
    for (let i = 0; i < chunk.length; i += 1) {
      crc = CRC_TABLE[(crc ^ (chunk[i] ?? 0)) & 0xff]! ^ (crc >>> 8);
    }
    if (budget) {
      budget.remaining -= chunk.length;
      if (budget.remaining < 0) {
        throw new ImportError(
          'DECOMPRESSION_LIMIT_EXCEEDED',
          'Decompressed data exceeds the configured limit',
        );
      }
    }
  };
  if (entry.method === 0) {
    count(compressed);
    yield compressed;
  } else if (entry.method === 8) {
    for await (const chunk of inflateChunks(compressed)) {
      count(chunk);
      yield chunk;
    }
  } else {
    throw new ImportError(
      'VALIDATION_ERROR',
      `Unsupported ZIP compression method ${entry.method} for "${entry.name}"`,
    );
  }
  if (produced !== entry.uncompressedSize) {
    throw new ImportError('VALIDATION_ERROR', `ZIP entry "${entry.name}" size does not match its header`);
  }
  if (((crc ^ 0xffffffff) >>> 0) !== entry.crc32) {
    throw new ImportError('VALIDATION_ERROR', `ZIP entry "${entry.name}" failed its integrity check`);
  }
}

export async function readEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntry,
  budget?: DecompressionBudget,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of streamEntry(bytes, entry, budget)) {
    chunks.push(chunk);
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function normalizeArchivePath(name: string): string {
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (out.length === 0) {
        throw new ImportError('UNSAFE_ARCHIVE_PATH', `Archive path "${name}" escapes the archive root`);
      }
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
