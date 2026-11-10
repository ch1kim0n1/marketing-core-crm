import { crc32 } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { createZip, readZip } from '../../src/exports/zip.ts';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('createZip', () => {
  it('round-trips entry names and bytes through readZip', () => {
    const entries = [
      { name: 'manifest.json', bytes: text('{"ok":true}\n') },
      { name: 'objects.jsonl', bytes: text('{"id":"a"}\n{"id":"b"}\n') },
      { name: 'dir/schema.json', bytes: text('{}') },
    ];
    const zip = createZip(entries);
    const parsed = readZip(zip);
    expect(parsed.map((entry) => entry.name)).toEqual([
      'manifest.json',
      'objects.jsonl',
      'dir/schema.json',
    ]);
    expect(new TextDecoder().decode(parsed[0]?.bytes)).toBe('{"ok":true}\n');
    expect(new TextDecoder().decode(parsed[1]?.bytes)).toBe('{"id":"a"}\n{"id":"b"}\n');
    expect(new TextDecoder().decode(parsed[2]?.bytes)).toBe('{}');
  });

  it('stores entries uncompressed with matching crc32', () => {
    const payload = text('hello export');
    const zip = createZip([{ name: 'f.txt', bytes: payload }]);
    // Local file header: sig(4) ver(2) flags(2) method(2) time(2) date(2)
    // crc(4) csize(4) usize(4) namelen(2) extralen(2).
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(8, true)).toBe(0); // method 0 = stored
    expect(view.getUint32(14, true)).toBe(crc32(payload) >>> 0);
    expect(view.getUint32(18, true)).toBe(payload.byteLength);
    expect(view.getUint32(22, true)).toBe(payload.byteLength);
    const nameLength = view.getUint16(26, true);
    const dataStart = 30 + nameLength;
    expect(new TextDecoder().decode(zip.subarray(30, dataStart))).toBe('f.txt');
    expect([...zip.subarray(dataStart, dataStart + payload.byteLength)]).toEqual([...payload]);
  });

  it('is deterministic for identical input', () => {
    const entries = [{ name: 'a.txt', bytes: text('same') }];
    expect([...createZip(entries)]).toEqual([...createZip(entries)]);
  });

  it('handles empty entry lists and binary bytes', () => {
    expect(readZip(createZip([]))).toEqual([]);
    const binary = new Uint8Array([0, 1, 2, 255, 254, 128]);
    const parsed = readZip(createZip([{ name: 'bin', bytes: binary }]));
    expect([...parsed[0]?.bytes ?? []]).toEqual([...binary]);
  });
});
