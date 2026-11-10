import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ImportTargetType, MappingIr } from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import {
  applyPlan,
  compileMapping,
  detectSource,
  parseArtifact,
  profileArtifact,
  proposeMapping,
  type ImportLimits,
  type ImportProfile,
  type ParsedArtifact,
  type SourceRow,
} from '../src/index.ts';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));
const OBJECT_TYPES = fileURLToPath(new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

const ARTIFACT_ID = '00000000-0000-4000-8000-0000000000cc';
const RELATION_TYPE_KEYS = ['contact_company'];

interface ObjectTypesFixture {
  object_types: Array<{ key: string; version: number; schema_json: Record<string, unknown> }>;
}

function targetTypes(): ImportTargetType[] {
  const fixture = JSON.parse(readFileSync(OBJECT_TYPES, 'utf8')) as ObjectTypesFixture;
  return fixture.object_types.map((t, i) => ({
    id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
    key: t.key,
    version: t.version,
    schema_json: t.schema_json,
    status: 'published',
  }));
}

function targetType(key: string): ImportTargetType {
  const found = targetTypes().find((t) => t.key === key);
  if (!found) throw new Error(`no fixture type ${key}`);
  return found;
}

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

async function parseAndProfile(name: string): Promise<{ parsed: ParsedArtifact; profile: ImportProfile }> {
  const parsed = await parseArtifact({ bytes: fixtureBytes(name), filename: name, limits: LIMITS });
  const profile = await profileArtifact(parsed);
  return { parsed, profile };
}

async function rowsOf(table: ParsedArtifact['tables'][number]): Promise<SourceRow[]> {
  const rows: SourceRow[] = [];
  for await (const row of table.rows) rows.push(row);
  return rows;
}

async function proposeFor(name: string): Promise<{ parsed: ParsedArtifact; profile: ImportProfile; ir: MappingIr }> {
  const { parsed, profile } = await parseAndProfile(name);
  const ir = proposeMapping({
    artifactId: ARTIFACT_ID,
    profile,
    targetTypes: targetTypes(),
    relationTypeKeys: RELATION_TYPE_KEYS,
  });
  expect(ir, `proposal for ${name}`).not.toBeNull();
  return { parsed, profile, ir: ir! };
}

async function compiledPlanFor(ir: MappingIr, parsed: ParsedArtifact) {
  const table = parsed.tables.find((t) => t.key === ir.source.table);
  expect(table, `table ${ir.source.table}`).toBeDefined();
  return compileMapping({
    ir,
    irSha256: 'd'.repeat(64),
    artifactSha256: parsed.sha256,
    columns: table!.columns,
    targetType: targetType(ir.target_type),
    relationTypeKeys: RELATION_TYPE_KEYS,
  });
}

describe('detectSource', () => {
  it('detects each fixture export with confidence 1', async () => {
    const cases = [
      ['f14_hubspot_contacts.csv', 'hubspot', 'contacts'],
      ['f14_hubspot_companies.csv', 'hubspot', 'companies'],
      ['f14_hubspot_deals.csv', 'hubspot', 'deals'],
      ['f15_pipedrive_persons.csv', 'pipedrive', 'persons'],
      ['f15_pipedrive_organizations.csv', 'pipedrive', 'organizations'],
      ['f15_pipedrive_deals.csv', 'pipedrive', 'deals'],
    ] as const;
    for (const [file, system, object] of cases) {
      const { profile } = await parseAndProfile(file);
      expect(profile.tables).toHaveLength(1);
      expect(profile.tables[0]!.detected_source).toEqual({ system, object, confidence: 1 });
    }
  });

  it('returns 0.8 confidence when 3 of 4 signature columns are present', () => {
    const headers = ['Record ID', 'First Name', 'Last Name', 'Phone Number', 'Job Title'];
    expect(detectSource(headers)).toEqual({ system: 'hubspot', object: 'contacts', confidence: 0.8 });
  });

  it('returns null for an ordinary CSV', async () => {
    const { profile } = await parseAndProfile('f01_contacts.csv');
    expect(profile.tables[0]!.detected_source).toBeUndefined();
  });

  it('normalizes case and spacing in header names', () => {
    expect(detectSource(['  RECORD   ID ', 'deal name', 'DEAL STAGE', 'Amount'])).toEqual({
      system: 'hubspot',
      object: 'deals',
      confidence: 1,
    });
  });
});

describe('proposeMapping presets', () => {
  it('F01 keeps the generic proposal unchanged', async () => {
    const { ir } = await proposeFor('f01_contacts.csv');
    expect(ir.target_type).toBe('contact');
    expect(ir.key).toEqual(['email']);
    expect(ir.fields).toContainEqual({ source: 'Email', target: 'email', transform: 'trim_lower' });
    expect(ir.fields).toContainEqual({ source: 'Full Name', target: 'name', transform: 'trim' });
    expect(ir.relationships).toEqual([]);
  });

  it('F14 contacts: preset maps name concat, lowercased email, external_id key', async () => {
    const { parsed, ir } = await proposeFor('f14_hubspot_contacts.csv');
    expect(ir.target_type).toBe('contact');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.relationships).toEqual([]);
    expect(ir.fields).toContainEqual({
      source: 'First Name',
      target: 'name',
      transform: 'concat',
      args: { sources: ['First Name', 'Last Name'], separator: ' ' },
    });
    expect(ir.fields).toContainEqual({ source: 'Email', target: 'email', transform: 'trim_lower' });
    expect(ir.fields).toContainEqual({ source: 'Phone Number', target: 'phone', transform: 'identity' });
    expect(ir.fields).toContainEqual({ source: 'Lifecycle Stage', target: 'lifecycle_stage', transform: 'identity' });
    expect(ir.fields).toContainEqual({ source: 'Original Source', target: 'source', transform: 'identity' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const byId = new Map(rows.map((r) => [r.values['Record ID'], applyPlan(plan, r)]));

    const avery = byId.get('1001')!;
    expect(avery.errors).toEqual([]);
    expect(avery.data.name).toBe('Avery Sample');
    expect(avery.data.email).toBe('avery@example.com');
    expect(avery.data.phone).toBe('+1 555 0101');
    expect(avery.data.lifecycle_stage).toBe('customer');
    expect(avery.key).toEqual(['1001']);

    const blank = byId.get('1004')!;
    expect(blank.errors).toEqual([]);
    expect(blank.data.email).toBeUndefined();
    expect(blank.key).toEqual(['1004']);

    const mixed = byId.get('1009')!;
    expect(mixed.data.email).toBe('indy@example.org');
  });

  it('F14 companies: preset maps domain lowercased', async () => {
    const { parsed, ir } = await proposeFor('f14_hubspot_companies.csv');
    expect(ir.target_type).toBe('company');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.fields).toContainEqual({ source: 'Company Domain Name', target: 'domain', transform: 'trim_lower' });
    expect(ir.fields).toContainEqual({ source: 'Industry', target: 'industry', transform: 'identity' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const first = applyPlan(plan, rows[0]!);
    expect(first.errors).toEqual([]);
    expect(first.data.name).toBe('Analytical Engines');
    expect(first.data.domain).toBe('analytical-engines.example.com');
    expect(first.key).toEqual(['2001']);
  });

  it('F14 deals: preset maps amount to minor units with currency column', async () => {
    const { parsed, ir } = await proposeFor('f14_hubspot_deals.csv');
    expect(ir.target_type).toBe('deal');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.fields).toContainEqual({
      source: 'Amount',
      target: 'amount_minor',
      transform: 'parse_decimal_minor_units',
      args: { currency_field: 'Currency' },
    });
    expect(ir.fields).toContainEqual({ source: 'Currency', target: 'currency', transform: 'identity' });
    expect(ir.fields).toContainEqual({ source: 'Close Date', target: 'expected_close', transform: 'parse_iso_date' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const byId = new Map(rows.map((r) => [r.values['Record ID'], applyPlan(plan, r)]));

    const usd = byId.get('3001')!;
    expect(usd.errors).toEqual([]);
    expect(usd.data.amount_minor).toBe(1500050);
    expect(usd.data.currency).toBe('USD');
    expect(usd.data.expected_close).toBe('2026-12-01');
    expect(usd.data.stage).toBe('appointmentscheduled');
    expect(usd.key).toEqual(['3001']);

    const eur = byId.get('3002')!;
    expect(eur.data.amount_minor).toBe(240000);
    expect(eur.data.currency).toBe('EUR');
  });

  it('F15 persons: preset maps Person - columns', async () => {
    const { parsed, ir } = await proposeFor('f15_pipedrive_persons.csv');
    expect(ir.target_type).toBe('contact');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.relationships).toEqual([]);
    expect(ir.fields).toContainEqual({ source: 'Person - Name', target: 'name', transform: 'trim' });
    expect(ir.fields).toContainEqual({ source: 'Person - Email', target: 'email', transform: 'trim_lower' });
    expect(ir.fields).toContainEqual({ source: 'Person - Phone', target: 'phone', transform: 'identity' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const byId = new Map(rows.map((r) => [r.values['Person - ID'], applyPlan(plan, r)]));

    const avery = byId.get('501')!;
    expect(avery.errors).toEqual([]);
    expect(avery.data.name).toBe('Avery Sample');
    expect(avery.data.email).toBe('avery@example.com');
    expect(avery.key).toEqual(['501']);

    const blank = byId.get('504')!;
    expect(blank.errors).toEqual([]);
    expect(blank.data.email).toBeUndefined();

    const mixed = byId.get('509')!;
    expect(mixed.data.email).toBe('indy@example.org');
  });

  it('F15 organizations: preset maps name and external_id', async () => {
    const { parsed, ir } = await proposeFor('f15_pipedrive_organizations.csv');
    expect(ir.target_type).toBe('company');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.fields).toContainEqual({ source: 'Organization - Name', target: 'name', transform: 'trim' });
    expect(ir.fields).toContainEqual({ source: 'Organization - ID', target: 'external_id', transform: 'identity' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const first = applyPlan(plan, rows[0]!);
    expect(first.errors).toEqual([]);
    expect(first.data.name).toBe('Analytical Engines');
    expect(first.key).toEqual(['601']);
  });

  it('F15 deals: preset maps value to minor units with Deal - Currency', async () => {
    const { parsed, ir } = await proposeFor('f15_pipedrive_deals.csv');
    expect(ir.target_type).toBe('deal');
    expect(ir.key).toEqual(['external_id']);
    expect(ir.fields).toContainEqual({
      source: 'Deal - Value',
      target: 'amount_minor',
      transform: 'parse_decimal_minor_units',
      args: { currency_field: 'Deal - Currency' },
    });
    expect(ir.fields).toContainEqual({ source: 'Deal - Expected close date', target: 'expected_close', transform: 'parse_iso_date' });

    const plan = await compiledPlanFor(ir, parsed);
    const rows = await rowsOf(parsed.tables[0]!);
    const byId = new Map(rows.map((r) => [r.values['Deal - ID'], applyPlan(plan, r)]));

    const usd = byId.get('701')!;
    expect(usd.errors).toEqual([]);
    expect(usd.data.amount_minor).toBe(1500050);
    expect(usd.data.currency).toBe('USD');
    expect(usd.data.expected_close).toBe('2026-12-01');
    expect(usd.key).toEqual(['701']);

    const eur = byId.get('702')!;
    expect(eur.data.amount_minor).toBe(240000);
    expect(eur.data.currency).toBe('EUR');
  });

  it('every fixture row applies cleanly against its preset plan', async () => {
    const files = [
      'f14_hubspot_contacts.csv',
      'f14_hubspot_companies.csv',
      'f14_hubspot_deals.csv',
      'f15_pipedrive_persons.csv',
      'f15_pipedrive_organizations.csv',
      'f15_pipedrive_deals.csv',
    ];
    for (const file of files) {
      const { parsed, ir } = await proposeFor(file);
      const plan = await compiledPlanFor(ir, parsed);
      const rows = await rowsOf(parsed.tables[0]!);
      expect(rows.length, file).toBeGreaterThan(0);
      for (const row of rows) {
        const applied = applyPlan(plan, row);
        expect(applied.errors, `${file} row ${row.row_number}`).toEqual([]);
      }
    }
  });

  it('HubSpot deals without a Currency column leave Amount unmapped and warn', async () => {
    const csv = 'Record ID,Deal Name,Deal Stage,Amount,Close Date\n4001,No currency deal,closedwon,500.00,2026-11-01\n';
    const parsed = await parseArtifact({
      bytes: new TextEncoder().encode(csv),
      filename: 'deals.csv',
      limits: LIMITS,
    });
    const profile = await profileArtifact(parsed);
    expect(profile.tables[0]!.detected_source).toEqual({ system: 'hubspot', object: 'deals', confidence: 1 });
    expect(profile.warnings).toContain('Amount has no currency column, so it was not mapped.');

    const ir = proposeMapping({
      artifactId: ARTIFACT_ID,
      profile,
      targetTypes: targetTypes(),
      relationTypeKeys: RELATION_TYPE_KEYS,
    });
    expect(ir).not.toBeNull();
    expect(ir!.target_type).toBe('deal');
    expect(ir!.fields.some((f) => f.target === 'amount_minor')).toBe(false);
    expect(ir!.fields.some((f) => f.target === 'currency')).toBe(false);
    expect(ir!.fields.map((f) => f.target)).not.toContain('amount_minor');
    expect(ir!.fields.map((f) => f.target)).toContain('title');
    expect(ir!.fields.map((f) => f.target)).toContain('stage');
  });
});
