import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  PARSER_VERSION,
  parseArtifact,
  profileArtifact,
  type ImportLimits,
  type ImportProfile,
  type ParsedArtifact,
} from '../src/index.ts';
import { buildZip } from './helpers/zip-builder.ts';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

async function parseAndProfile(
  bytes: Uint8Array,
  filename: string,
  opts?: { sampleSize?: number },
): Promise<ImportProfile> {
  const parsed = await parseArtifact({ bytes, filename, limits: LIMITS });
  return profileArtifact(parsed, opts);
}

function column(profile: ImportProfile, tableKey: string, name: string) {
  const table = profile.tables.find((t) => t.key === tableKey);
  expect(table, `table ${tableKey} exists`).toBeDefined();
  const col = table!.columns.find((c) => c.name === name);
  expect(col, `column ${name} exists`).toBeDefined();
  return col!;
}

describe('profileArtifact', () => {
  it('profiles F01 with email typing, ratios and key candidates', async () => {
    const profile = await parseAndProfile(fixtureBytes('f01_contacts.csv'), 'f01_contacts.csv');
    expect(profile.artifact_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(profile.parser_version).toBe(PARSER_VERSION);
    expect(profile.tables).toHaveLength(1);
    const table = profile.tables[0]!;
    expect(table.key).toBe('f01_contacts');
    expect(table.row_count).toBe(2);
    expect(column(profile, 'f01_contacts', 'Email').inferred_type).toBe('email');
    expect(column(profile, 'f01_contacts', 'contact_id').inferred_type).toBe('string');
    expect(column(profile, 'f01_contacts', 'Email').null_ratio).toBe(0);
    expect(column(profile, 'f01_contacts', 'Email').unique_ratio).toBe(1);
    expect(table.key_candidates).toContain('contact_id');
    expect(table.key_candidates).toContain('Email');
    expect(table.relation_candidates).toEqual([]);
  });

  it('finds the F02 relation candidate contacts.CompanyID to companies.company_id', async () => {
    const zip = buildZip([
      { name: 'companies.csv', data: fixtureBytes('f02_companies.csv') },
      { name: 'contacts.csv', data: fixtureBytes('f02_contacts.csv') },
    ]);
    const profile = await parseAndProfile(zip, 'f02.zip');
    expect(profile.tables.map((t) => t.key)).toEqual(['companies', 'contacts']);
    const contacts = profile.tables.find((t) => t.key === 'contacts')!;
    expect(contacts.row_count).toBe(4);
    expect(contacts.relation_candidates).toHaveLength(1);
    const candidate = contacts.relation_candidates[0]!;
    expect(candidate).toMatchObject({
      source_column: 'CompanyID',
      target_table: 'companies',
      target_column: 'company_id',
      overlap_ratio: 1,
      confidence: 1,
    });
    expect(candidate.evidence.length).toBeGreaterThanOrEqual(2);
    expect(candidate.evidence[0]).toContain('2 of 2 distinct values');
    expect(candidate.evidence[0]).toContain('contacts.CompanyID');
    expect(candidate.evidence[0]).toContain('companies.company_id');
    const companies = profile.tables.find((t) => t.key === 'companies')!;
    expect(companies.relation_candidates).toEqual([]);
    expect(column(profile, 'contacts', 'CompanyID').null_ratio).toBe(0.25);
    expect(column(profile, 'contacts', 'CompanyID').unique_ratio).toBe(0.5);
    expect(column(profile, 'companies', 'company_id').unique_ratio).toBe(1);
  });

  it('types F11 tags as array and reports ARRAY_NOT_SCALAR', async () => {
    const profile = await parseAndProfile(fixtureBytes('f11_contacts.json'), 'f11_contacts.json');
    expect(profile.tables[0]!.columns.map((c) => c.name)).toEqual([
      'id',
      'name',
      'email',
      'company.id',
      'company.name',
      'address.city',
      'tags',
    ]);
    expect(column(profile, 'f11_contacts', 'tags').inferred_type).toBe('array');
    expect(column(profile, 'f11_contacts', 'email').inferred_type).toBe('email');
    expect(profile.warnings).toContain('ARRAY_NOT_SCALAR');
  });

  it('profiles F12 columns without applying quarantine transforms', async () => {
    const profile = await parseAndProfile(fixtureBytes('f12_deals.csv'), 'f12_deals.csv');
    const table = profile.tables[0]!;
    expect(table.row_count).toBe(7);
    expect(column(profile, 'f12_deals', 'Amount').inferred_type).toBe('decimal');
    expect(column(profile, 'f12_deals', 'Expected Close').inferred_type).toBe('date');
    expect(column(profile, 'f12_deals', 'Currency').inferred_type).toBe('string');
    expect(column(profile, 'f12_deals', 'deal_id').inferred_type).toBe('string');
  });

  it('produces deterministic output for the same bytes', async () => {
    const bytes = fixtureBytes('f02_contacts.csv');
    const first = await parseAndProfile(bytes, 'f02_contacts.csv');
    const second = await parseAndProfile(bytes, 'f02_contacts.csv');
    expect(second).toEqual(first);
  });

  it('honours sampleSize and marks truncated statistics', async () => {
    const parsed: ParsedArtifact = await parseArtifact({
      bytes: new TextEncoder().encode('id,v\n1,a\n2,b\n3,c\n'),
      filename: 'sample.csv',
      limits: LIMITS,
    });
    const profile = await profileArtifact(parsed, { sampleSize: 2 });
    const table = profile.tables[0]!;
    expect(table.row_count).toBe(3);
    const idCol = table.columns.find((c) => c.name === 'id')!;
    expect(idCol.evidence.some((e) => e.includes('first 2 of 3 rows'))).toBe(true);
  });
});
