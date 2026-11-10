// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  astFromGroups,
  builderRowIssues,
  cellText,
  segmentSummary,
  summarizeFilter,
  toMinorUnits,
  type BuilderGroup,
  type BuilderRow,
  type OperatorKey,
} from '../src/lib/crm.ts';
import { BULK_CONTACT_COUNT, BULK_WORKSPACE_ID } from '../src/mocks/crm-seed.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

const BASE = 'http://localhost';

function row(field: string, operator: OperatorKey, value = ''): BuilderRow {
  return { id: `r-${field}-${operator}-${value}`, field, operator, value };
}

function group(op: 'and' | 'or', rows: BuilderRow[]): BuilderGroup {
  return { id: `g-${op}-${rows.length}`, op, rows };
}

describe('segment summary text', () => {
  it('joins conditions with AND inside one group', () => {
    const groups = [
      group('and', [row('lifecycle_stage', 'equals', 'qualified'), row('email', 'is_not_empty')]),
    ];
    const ast = astFromGroups(groups);
    expect(ast).not.toBeNull();
    expect(segmentSummary(ast)).toBe('Contacts where Stage equals qualified AND Email is not empty');
  });

  it('joins conditions with OR inside one group', () => {
    const groups = [
      group('or', [row('lifecycle_stage', 'equals', 'qualified'), row('email', 'is_not_empty')]),
    ];
    expect(segmentSummary(astFromGroups(groups))).toBe(
      'Contacts where Stage equals qualified OR Email is not empty',
    );
  });

  it('combines groups with AND and keeps the inner joiner in parentheses', () => {
    const groups = [
      group('and', [row('lifecycle_stage', 'equals', 'qualified'), row('email', 'is_not_empty')]),
      group('or', [row('name', 'contains', 'Al'), row('source', 'equals', 'webinar')]),
    ];
    expect(segmentSummary(astFromGroups(groups))).toBe(
      'Contacts where (Stage equals qualified AND Email is not empty) AND (Name contains Al OR Source equals webinar)',
    );
  });

  it('summarizes an empty builder as no conditions', () => {
    expect(summarizeFilter(null)).toBe('no conditions');
    expect(segmentSummary(null)).toBe('Contacts where no conditions');
  });
});

describe('builderRowIssues', () => {
  it('flags a row with no field', () => {
    const issues = builderRowIssues([group('and', [row('', 'equals', 'x')])]);
    expect(issues).toContain('Condition 1 needs a field.');
  });

  it('flags a row missing its value', () => {
    const issues = builderRowIssues([group('and', [row('email', 'equals', '  ')])]);
    expect(issues).toContain('Condition 1 needs a value.');
  });

  it('does not flag is empty or is not empty rows', () => {
    const issues = builderRowIssues([group('and', [row('email', 'is_not_empty'), row('phone', 'is_empty')])]);
    expect(issues).toEqual([]);
  });
});

describe('toMinorUnits', () => {
  it('converts major units to minor units per currency', () => {
    expect(toMinorUnits('500', 'USD')).toBe(50000);
    expect(toMinorUnits('1.5', 'EUR')).toBe(150);
    expect(toMinorUnits('10', 'JPY')).toBe(10);
    expect(toMinorUnits('0', 'USD')).toBe(0);
  });

  it('rejects text that is not a non-negative number', () => {
    expect(toMinorUnits('', 'USD')).toBeNull();
    expect(toMinorUnits('abc', 'USD')).toBeNull();
    expect(toMinorUnits('-5', 'USD')).toBeNull();
    expect(toMinorUnits('1e999', 'USD')).toBeNull();
  });
});

describe('cellText', () => {
  it('renders missing values as a dash and objects as JSON', () => {
    expect(cellText(null)).toBe('—');
    expect(cellText(undefined)).toBe('—');
    expect(cellText('Ada')).toBe('Ada');
    expect(cellText(42)).toBe('42');
    expect(cellText({ a: 1 })).toBe('{"a":1}');
  });
});

// ------------------------------------------------------------- mock paging

describe('mock segment members paging', () => {
  beforeAll(() => server.listen());
  afterAll(() => server.close());
  beforeEach(() => resetMockState());

  it('pages members across the 10k contact fixture without duplicates', async () => {
    const headers = {
      'content-type': 'application/json',
      'X-Workspace-ID': BULK_WORKSPACE_ID,
      'Idempotency-Key': crypto.randomUUID(),
    };
    const created = await fetch(`${BASE}/v1/crm/segments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Everyone with email',
        filter_ast: { op: 'and', clauses: [{ field: 'email', cmp: 'not_null' }] },
      }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { data: { id: string; member_count?: number } };
    expect(createdBody.data.member_count).toBe(BULK_CONTACT_COUNT);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let total = 0;
    let firstMemberCount: number | null = null;
    do {
      const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const response = await fetch(`${BASE}/v1/crm/segments/${createdBody.data.id}/members${suffix}`, {
        headers: { 'X-Workspace-ID': BULK_WORKSPACE_ID },
      });
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        data: { id: string }[];
        meta: { next_cursor: string | null; member_count?: number };
      };
      expect(page.data.length).toBeLessThanOrEqual(50);
      if (firstMemberCount === null) firstMemberCount = page.meta.member_count ?? null;
      for (const item of page.data) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      total += page.data.length;
      cursor = page.meta.next_cursor;
      pages += 1;
    } while (cursor !== null && pages < 250);

    expect(cursor).toBeNull();
    expect(pages).toBe(Math.ceil(BULK_CONTACT_COUNT / 50));
    expect(total).toBe(BULK_CONTACT_COUNT);
    expect(seen.size).toBe(BULK_CONTACT_COUNT);
    expect(firstMemberCount).toBe(BULK_CONTACT_COUNT);
  }, 120_000);
});
