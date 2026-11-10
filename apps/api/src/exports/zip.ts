import { crc32 } from 'node:zlib';

// Minimal stored (uncompressed) zip writer using node:zlib crc32, plus a tiny
// reader used only by tests. Entries are written in the order given; the DOS
// timestamp is fixed at 1980-01-01 so identical inputs produce identical bytes.

export interface ZipEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

function dosDateTime(): { date: number; time: number } {
  // 1980-01-01 00:00:00, the earliest value the zip format allows:
  // date = ((year - 1980) << 9) | (month << 5) | day.
  return { date: (1 << 5) | 1, time: 0 };
}

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
}

export function createZip(entries: readonly ZipEntry[]): Uint8Array {
  const nameBytes = entries.map((entry) => new TextEncoder().encode(entry.name));
  const { date, time } = dosDateTime();

  const localParts: number[] = [];
  const centralParts: number[] = [];
  let offset = 0;

  entries.forEach((entry, index) => {
    const name = nameBytes[index] as Uint8Array;
    const crc = crc32(entry.bytes) >>> 0;
    const size = entry.bytes.byteLength;

    localParts.push(
      ...u32(0x04034b50),
      ...u16(20), // version needed
      ...u16(0x0800), // UTF-8 names
      ...u16(0), // stored
      ...u16(time),
      ...u16(date),
      ...u32(crc),
      ...u32(size),
      ...u32(size),
      ...u16(name.byteLength),
      ...u16(0), // extra length
      ...name,
    );
    for (const byte of entry.bytes) localParts.push(byte);

    centralParts.push(
      ...u32(0x02014b50),
      ...u16(20), // version made by
      ...u16(20), // version needed
      ...u16(0x0800),
      ...u16(0),
      ...u16(time),
      ...u16(date),
      ...u32(crc),
      ...u32(size),
      ...u32(size),
      ...u16(name.byteLength),
      ...u16(0), // extra
      ...u16(0), // comment
      ...u16(0), // disk number
      ...u16(0), // internal attrs
      ...u32(0), // external attrs
      ...u32(offset),
      ...name,
    );

    offset += 30 + name.byteLength + size;
  });

  const centralOffset = offset;
  const centralSize = centralParts.length;
  const count = entries.length;

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  const write = (bytes: readonly number[]): void => {
    for (const byte of bytes) {
      out[pos] = byte;
      pos += 1;
    }
  };
  write(localParts);
  write(centralParts);
  write([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(count),
    ...u16(count),
    ...u32(centralSize),
    ...u32(centralOffset),
    ...u16(0),
  ]);
  return out;
}

// Test-only reader: parses the stored entries back out of a zip produced by
// createZip. Supports exactly what the writer emits (method 0, no data
// descriptors, UTF-8 names).
export function readZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: ZipEntry[] = [];
  let pos = 0;
  const decoder = new TextDecoder();
  while (pos + 4 <= bytes.byteLength && view.getUint32(pos, true) === 0x04034b50) {
    const method = view.getUint16(pos + 8, true);
    const compressedSize = view.getUint32(pos + 18, true);
    const nameLength = view.getUint16(pos + 26, true);
    const extraLength = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
    const dataStart = nameStart + nameLength + extraLength;
    if (method !== 0) throw new Error(`readZip: unsupported method ${method}`);
    entries.push({
      name,
      bytes: bytes.slice(dataStart, dataStart + compressedSize),
    });
    pos = dataStart + compressedSize;
  }
  return entries;
}
