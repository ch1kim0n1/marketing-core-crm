import { describe, expect, it } from 'vitest';
import { DomainError, type ObjectRecord } from '@bc/contracts';

import {
  CRM_METRICS,
  evaluateMetricRecords,
  isValidTimeZone,
  metricDefinition,
  parseCrmFilterAst,
  parseDealTransition,
  parsePipelineCreate,
  parseSegmentCreate,
  parseViewCreate,
  startOfDayInTimeZone,
  toMinorUnits,
  windowStartIso,
} from '../../src/crm.ts';

function expectValidation(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('VALIDATION_ERROR');
    return error as DomainError;
  }
  throw new Error('expected VALIDATION_ERROR');
}

const SIMPLE_FILTER = { op: 'and', clauses: [{ field: 'email', cmp: 'contains', value: '@example.com' }] };

describe('parseCrmFilterAst', () => {
  it('accepts a simple and/or filter', () => {
    const ast = parseCrmFilterAst(SIMPLE_FILTER);
    expect(ast).toEqual(SIMPLE_FILTER);
  });

  it('accepts nested groups up to depth 4', () => {
    const clause = { field: 'a', cmp: 'eq', value: 1 };
    const depth4 = {
      op: 'and',
      clauses: [{ op: 'or', clauses: [{ op: 'and', clauses: [{ op: 'or', clauses: [clause] }] }] }],
    };
    expect(() => parseCrmFilterAst(depth4)).not.toThrow();
  });

  it('rejects nesting deeper than 4', () => {
    const clause = { field: 'a', cmp: 'eq', value: 1 };
    const deep = {
      op: 'and',
      clauses: [
        { op: 'or', clauses: [{ op: 'and', clauses: [{ op: 'or', clauses: [{ op: 'and', clauses: [clause] }] }] }] },
      ],
    };
    const error = expectValidation(() => parseCrmFilterAst(deep));
    expect(error.details?.some((d) => d.reason.includes('nesting'))).toBe(true);
  });

  it('rejects more than 50 clauses', () => {
    const clauses = Array.from({ length: 51 }, (_, i) => ({ field: `f${i}`, cmp: 'eq', value: i }));
    const error = expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses }),
    );
    expect(error.details?.some((d) => d.reason.includes('50'))).toBe(true);
  });

  it('accepts exactly 50 clauses', () => {
    const clauses = Array.from({ length: 50 }, (_, i) => ({ field: `f${i}`, cmp: 'eq', value: i }));
    expect(() => parseCrmFilterAst({ op: 'and', clauses })).not.toThrow();
  });

  it('rejects a clause at the root', () => {
    expectValidation(() => parseCrmFilterAst({ field: 'a', cmp: 'eq', value: 1 }));
  });

  it('rejects an unknown op and cmp', () => {
    expectValidation(() => parseCrmFilterAst({ op: 'xor', clauses: [] }));
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'regex', value: 'x' }] }),
    );
  });

  it('rejects field names outside the pattern', () => {
    for (const field of ['Name', '1abc', 'a-b', 'a.b', '']) {
      expectValidation(() =>
        parseCrmFilterAst({ op: 'and', clauses: [{ field, cmp: 'eq', value: 1 }] }),
      );
    }
  });

  it('rejects is_null and not_null clauses that carry a value', () => {
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'is_null', value: null }] }),
    );
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'not_null', value: 'x' }] }),
    );
    expect(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'is_null' }] }),
    ).not.toThrow();
  });

  it('requires a value for non-null comparisons', () => {
    expectValidation(() => parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'eq' }] }));
  });

  it('requires a string value for contains and non-null for ordering', () => {
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'contains', value: 5 }] }),
    );
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'gt', value: null }] }),
    );
  });

  it('rejects unexpected keys', () => {
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [], extra: true }),
    );
    expectValidation(() =>
      parseCrmFilterAst({ op: 'and', clauses: [{ field: 'a', cmp: 'eq', value: 1, extra: 2 }] }),
    );
  });
});

describe('isValidTimeZone', () => {
  it('accepts IANA names and UTC', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Asia/Tokyo')).toBe(true);
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
  });

  it('rejects invalid names', () => {
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
  });
});

describe('startOfDayInTimeZone and windowStartIso', () => {
  it('floors to midnight UTC', () => {
    const start = startOfDayInTimeZone(new Date('2026-11-10T15:30:00Z'), 'UTC');
    expect(start.toISOString()).toBe('2026-11-10T00:00:00.000Z');
  });

  it('floors to local midnight in a negative offset zone', () => {
    const start = startOfDayInTimeZone(new Date('2026-11-10T15:30:00Z'), 'America/New_York');
    expect(start.toISOString()).toBe('2026-11-10T05:00:00.000Z');
  });

  it('floors to local midnight in a positive offset zone', () => {
    const start = startOfDayInTimeZone(new Date('2026-11-10T15:30:00Z'), 'Asia/Tokyo');
    expect(start.toISOString()).toBe('2026-11-10T15:00:00.000Z');
  });

  it('handles the spring DST transition', () => {
    // 2026-03-08 US spring forward happens at 2am local; midnight that day is
    // still EST (UTC-5), so local midnight is 05:00Z.
    const start = startOfDayInTimeZone(new Date('2026-03-08T12:00:00Z'), 'America/New_York');
    expect(start.toISOString()).toBe('2026-03-08T05:00:00.000Z');
  });

  it('computes the 7d window at start of day in the given timezone', () => {
    const now = new Date('2026-11-10T15:30:00Z');
    expect(windowStartIso(now, '7d', 'UTC')).toBe('2026-11-03T00:00:00.000Z');
    // shifted instant is 2026-11-03T15:30Z = 10:30 EST on Nov 3; midnight EST is 05:00Z.
    expect(windowStartIso(now, '7d', 'America/New_York')).toBe('2026-11-03T05:00:00.000Z');
    // shifted instant is Nov 4 00:30 JST; midnight JST Nov 4 is Nov 3 15:00Z.
    expect(windowStartIso(now, '7d', 'Asia/Tokyo')).toBe('2026-11-03T15:00:00.000Z');
  });

  it('computes the 30d window across a DST change', () => {
    const now = new Date('2026-04-15T12:00:00Z');
    // shifted = 2026-03-16T12:00Z = 08:00 EDT Mar 16; midnight EDT = 04:00Z.
    expect(windowStartIso(now, '30d', 'America/New_York')).toBe('2026-03-16T04:00:00.000Z');
  });
});

describe('toMinorUnits', () => {
  it('accepts numbers and numeric strings', () => {
    expect(toMinorUnits(123)).toBe(123);
    expect(toMinorUnits('123')).toBe(123);
    expect(toMinorUnits(' 4.5 ')).toBe(4.5);
    expect(toMinorUnits(0)).toBe(0);
  });

  it('rejects non-numeric values', () => {
    expect(toMinorUnits('abc')).toBeNull();
    expect(toMinorUnits('')).toBeNull();
    expect(toMinorUnits(null)).toBeNull();
    expect(toMinorUnits(undefined)).toBeNull();
    expect(toMinorUnits(true)).toBeNull();
    expect(toMinorUnits(Number.NaN)).toBeNull();
    expect(toMinorUnits(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toMinorUnits({})).toBeNull();
  });
});

function record(data: Record<string, unknown>): ObjectRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    tenant_id: '22222222-2222-4222-8222-222222222222',
    type_id: '33333333-3333-4333-8333-333333333333',
    data,
    version: 1,
    source_ref: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    deleted_at: null,
  };
}

describe('evaluateMetricRecords', () => {
  const openValue = metricDefinition('deals_open_value_minor');
  const openCount = metricDefinition('deals_open_count');
  const contacts = metricDefinition('contacts_total');
  if (openValue === null || openCount === null || contacts === null) {
    throw new Error('metric definitions missing');
  }

  it('returns 0 for empty count metrics and null for empty value metrics', () => {
    expect(evaluateMetricRecords(openCount, [])).toEqual({
      value: 0,
      sourceCoverage: 1,
      mixedCurrencies: false,
    });
    expect(evaluateMetricRecords(openValue, [])).toEqual({
      value: null,
      sourceCoverage: 1,
      mixedCurrencies: false,
    });
    expect(evaluateMetricRecords(contacts, [])).toMatchObject({ value: 0, sourceCoverage: 1 });
  });

  it('sums amount_minor for a single currency', () => {
    const result = evaluateMetricRecords(openValue, [
      record({ stage: 'negotiation', currency: 'USD', amount_minor: 1000 }),
      record({ stage: 'prospect', currency: 'USD', amount_minor: '250' }),
      record({ currency: 'USD' }),
    ]);
    expect(result.value).toBe(1250);
    expect(result.mixedCurrencies).toBe(false);
    // the web client reads the currency from the definition text
    expect(result.currency).toBe('USD');
    // one of three records lacks a usable amount_minor
    expect(result.sourceCoverage).toBeCloseTo(2 / 3);
  });

  it('returns null value for mixed currencies', () => {
    const result = evaluateMetricRecords(openValue, [
      record({ stage: 'a', currency: 'USD', amount_minor: 100 }),
      record({ stage: 'b', currency: 'EUR', amount_minor: 200 }),
    ]);
    expect(result.value).toBeNull();
    expect(result.mixedCurrencies).toBe(true);
    expect(result.sourceCoverage).toBe(1);
  });

  it('returns null value when any counted deal lacks a currency', () => {
    const result = evaluateMetricRecords(openValue, [
      record({ stage: 'a', currency: 'USD', amount_minor: 100 }),
      record({ stage: 'b', amount_minor: 200 }),
    ]);
    expect(result.value).toBeNull();
    expect(result.mixedCurrencies).toBe(true);
  });

  it('counts records and lowers coverage when the needed field is missing', () => {
    const result = evaluateMetricRecords(openCount, [
      record({ stage: 'negotiation' }),
      record({}),
      record({ stage: 'prospect' }),
    ]);
    expect(result.value).toBe(3);
    expect(result.sourceCoverage).toBeCloseTo(2 / 3);
  });

  it('reports full coverage for totals', () => {
    const result = evaluateMetricRecords(contacts, [record({}), record({ name: 'x' })]);
    expect(result.value).toBe(2);
    expect(result.sourceCoverage).toBe(1);
  });
});

describe('metricDefinition', () => {
  it('covers the contract allowlist', () => {
    expect(CRM_METRICS.map((m) => m.key)).toEqual([
      'contacts_total',
      'companies_total',
      'leads_open_count',
      'deals_open_count',
      'deals_open_value_minor',
      'deals_won_count',
      'deals_won_value_minor',
      'campaigns_active_count',
    ]);
    expect(metricDefinition('deals_open_count')?.unit).toBe('count');
    expect(metricDefinition('deals_open_value_minor')?.unit).toBe('minor_currency');
    expect(metricDefinition('nope')).toBeNull();
  });
});

describe('parsePipelineCreate', () => {
  const valid = {
    name: 'Sales',
    stages: [
      { key: 'new', name: 'New', position: 1 },
      { key: 'won', name: 'Won', position: 3 },
      { key: 'lost', name: 'Lost', position: 2 },
    ],
  };

  it('accepts a valid pipeline', () => {
    const input = parsePipelineCreate(valid);
    expect(input.name).toBe('Sales');
    expect(input.stages).toHaveLength(3);
  });

  it('rejects duplicate stage keys and positions', () => {
    expectValidation(() =>
      parsePipelineCreate({
        name: 'x',
        stages: [
          { key: 'a', name: 'A', position: 1 },
          { key: 'a', name: 'B', position: 2 },
        ],
      }),
    );
    expectValidation(() =>
      parsePipelineCreate({
        name: 'x',
        stages: [
          { key: 'a', name: 'A', position: 1 },
          { key: 'b', name: 'B', position: 1 },
        ],
      }),
    );
  });

  it('rejects invalid stage keys, empty stages and oversized input', () => {
    expectValidation(() =>
      parsePipelineCreate({ name: 'x', stages: [{ key: 'Bad-Key', name: 'A', position: 0 }] }),
    );
    expectValidation(() => parsePipelineCreate({ name: 'x', stages: [] }));
    expectValidation(() =>
      parsePipelineCreate({
        name: 'x',
        stages: Array.from({ length: 31 }, (_, i) => ({ key: `s${i}`, name: 'S', position: i })),
      }),
    );
    expectValidation(() => parsePipelineCreate({ name: '', stages: valid.stages }));
    expectValidation(() => parsePipelineCreate({ name: 'x', stages: valid.stages, extra: 1 }));
  });
});

describe('parseDealTransition', () => {
  it('accepts a valid body', () => {
    expect(parseDealTransition({ to_stage: 'won', expected_version: 2 })).toEqual({
      to_stage: 'won',
      expected_version: 2,
    });
  });

  it('rejects missing and invalid fields', () => {
    expectValidation(() => parseDealTransition({ expected_version: 1 }));
    expectValidation(() => parseDealTransition({ to_stage: 'won' }));
    expectValidation(() => parseDealTransition({ to_stage: 'won', expected_version: 0 }));
    expectValidation(() => parseDealTransition({ to_stage: 'won', expected_version: 1.5 }));
    expectValidation(() => parseDealTransition({ to_stage: '', expected_version: 1 }));
    expectValidation(() => parseDealTransition(null));
  });
});

describe('parseSegmentCreate and parseViewCreate', () => {
  it('accepts a valid segment', () => {
    const input = parseSegmentCreate({ name: 'VIP', filter_ast: SIMPLE_FILTER });
    expect(input.name).toBe('VIP');
    expect(input.filter_ast).toEqual(SIMPLE_FILTER);
  });

  it('rejects a segment with an invalid filter', () => {
    expectValidation(() =>
      parseSegmentCreate({ name: 'x', filter_ast: { op: 'and', clauses: [{ field: 'A', cmp: 'eq', value: 1 }] } }),
    );
    expectValidation(() => parseSegmentCreate({ name: 'x' }));
    expectValidation(() => parseSegmentCreate({ filter_ast: SIMPLE_FILTER }));
  });

  it('accepts a valid view and optional name', () => {
    const input = parseViewCreate({
      type: 'contact',
      filter_ast: SIMPLE_FILTER,
      sort: [{ field: 'name', direction: 'asc' }],
      columns: ['name', 'email'],
      name: 'Main',
    });
    expect(input.type).toBe('contact');
    expect(input.columns).toEqual(['name', 'email']);
    expect(input.name).toBe('Main');
  });

  it('rejects invalid view fields', () => {
    expectValidation(() =>
      parseViewCreate({ type: 'contact', filter_ast: SIMPLE_FILTER, sort: 'x', columns: [] }),
    );
    expectValidation(() =>
      parseViewCreate({ type: 'contact', filter_ast: SIMPLE_FILTER, sort: [], columns: [5] }),
    );
    expectValidation(() =>
      parseViewCreate({ type: 'contact', filter_ast: SIMPLE_FILTER, sort: [], columns: [], name: 3 }),
    );
    expectValidation(() =>
      parseViewCreate({ type: 'x'.repeat(65), filter_ast: SIMPLE_FILTER, sort: [], columns: [] }),
    );
  });
});
