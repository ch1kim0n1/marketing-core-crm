import { describe, expect, it } from 'vitest';

import { loadFixture } from './harness/index.ts';

describe('loadFixture', () => {
  it('returns file bytes and parsed expected JSON for F01', async () => {
    const fixture = await loadFixture('f01');
    expect(fixture.id).toBe('f01');
    expect(fixture.fixture).toBe('F01');
    expect(fixture.files).toHaveLength(1);
    const file = fixture.files[0];
    expect(file?.name).toBe('f01_contacts.csv');
    expect(file?.bytes.byteLength).toBeGreaterThan(0);
    expect(file?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const text = new TextDecoder().decode(file?.bytes);
    expect(text.toLowerCase()).toContain('alice@acme.example');

    const expected = fixture.expected as { source_rows: number; objects_imported: number };
    expect(expected.source_rows).toBe(2);
    expect(expected.objects_imported).toBe(2);
  });

  it('returns every data file sorted by name for F02', async () => {
    const fixture = await loadFixture('F02');
    expect(fixture.fixture).toBe('F02');
    expect(fixture.files.map((file) => file.name)).toEqual([
      'f02_companies.csv',
      'f02_contacts.csv',
    ]);
    const expected = fixture.expected as { relations_created: number };
    expect(expected.relations_created).toBe(3);
  });

  it('returns expected JSON with no data files for F09 which reuses F01', async () => {
    const fixture = await loadFixture('f09');
    expect(fixture.files).toEqual([]);
    expect(fixture.expected).not.toBeNull();
  });

  it('returns the manifest file and null expected for F07', async () => {
    const fixture = await loadFixture('f07');
    expect(fixture.files.map((file) => file.name)).toEqual(['f07_manifest.json']);
    expect(fixture.expected).toBeNull();
  });

  it('rejects an unknown fixture id', async () => {
    await expect(loadFixture('f99')).rejects.toThrow(/no files found/);
  });

  it('rejects a malformed id', async () => {
    await expect(loadFixture('contacts')).rejects.toThrow(/expected an id/);
  });
});
