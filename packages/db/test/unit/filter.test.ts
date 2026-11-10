import { describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { FilterAst } from '@bc/contracts';

import { compileFilter } from '../../src/filter.ts';

describe('compileFilter', () => {
  it('compiles equality to a parameterized jsonb comparison', () => {
    const filter: FilterAst = {
      op: 'and',
      clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'lead' }],
    };
    const compiled = compileFilter(filter, 3);
    expect(compiled.sql).toContain('data -> $3');
    expect(compiled.sql).toContain('= $4::jsonb');
    expect(compiled.params).toEqual(['lifecycle_stage', '"lead"']);
    expect(compiled.sql).not.toContain('lead');
    expect(compiled.sql).not.toContain('lifecycle_stage');
  });

  it('nests and/or groups with parentheses', () => {
    const filter: FilterAst = {
      op: 'or',
      clauses: [
        { field: 'a', cmp: 'eq', value: 1 },
        {
          op: 'and',
          clauses: [
            { field: 'b', cmp: 'gt', value: 2 },
            { field: 'c', cmp: 'is_null' },
          ],
        },
      ],
    };
    const compiled = compileFilter(filter);
    expect(compiled.sql.startsWith('(')).toBe(true);
    expect(compiled.sql).toContain(' OR ');
    expect(compiled.sql).toContain(' AND ');
    expect(compiled.sql).toContain('jsonb_typeof');
    expect(compiled.sql).toContain('IS NULL');
  });

  it('compiles contains as a parameterized position() check', () => {
    const compiled = compileFilter({
      op: 'and',
      clauses: [{ field: 'name', cmp: 'contains', value: 'acme' }],
    });
    expect(compiled.sql).toContain('position($2 in (data ->> $1)) > 0');
    expect(compiled.params).toEqual(['name', 'acme']);
  });

  it('compiles neq with IS DISTINCT FROM', () => {
    const compiled = compileFilter({
      op: 'and',
      clauses: [{ field: 'stage', cmp: 'neq', value: 'won' }],
    });
    expect(compiled.sql).toContain('IS DISTINCT FROM');
  });

  it('treats eq null as is_null and neq null as not_null', () => {
    const compiled = compileFilter({
      op: 'and',
      clauses: [
        { field: 'notes', cmp: 'eq', value: null },
        { field: 'email', cmp: 'neq', value: null },
      ],
    });
    expect(compiled.sql).toContain('IS NULL');
    expect(compiled.sql).toContain('IS NOT NULL');
  });

  it('returns TRUE for an empty clause list', () => {
    const compiled = compileFilter({ op: 'and', clauses: [] });
    expect(compiled.sql).toBe('TRUE');
    expect(compiled.params).toEqual([]);
  });

  it('rejects an invalid field name', () => {
    expect(() =>
      compileFilter({ op: 'and', clauses: [{ field: 'Name; DROP', cmp: 'eq', value: 1 }] }),
    ).toThrowError(DomainError);
  });

  it('rejects a clause missing its value', () => {
    expect(() =>
      compileFilter({ op: 'and', clauses: [{ field: 'a', cmp: 'eq' }] }),
    ).toThrowError(DomainError);
  });

  it('rejects contains with a non-string value', () => {
    expect(() =>
      compileFilter({ op: 'and', clauses: [{ field: 'a', cmp: 'contains', value: 5 }] }),
    ).toThrowError(DomainError);
  });

  it('rejects gt with a null value', () => {
    expect(() =>
      compileFilter({ op: 'and', clauses: [{ field: 'a', cmp: 'gt', value: null }] }),
    ).toThrowError(DomainError);
  });

  it('rejects an unknown operator and an over-deep tree', () => {
    expect(() =>
      compileFilter({
        op: 'and',
        clauses: [{ field: 'a', cmp: 'like', value: 'x' } as never],
      }),
    ).toThrowError(DomainError);

    let deep: FilterAst = { op: 'and', clauses: [{ field: 'a', cmp: 'eq', value: 1 }] };
    for (let i = 0; i < 12; i += 1) {
      deep = { op: 'and', clauses: [deep] };
    }
    expect(() => compileFilter(deep)).toThrowError(DomainError);
  });

  it('honours startParam for placeholder numbering', () => {
    const compiled = compileFilter(
      { op: 'and', clauses: [{ field: 'a', cmp: 'eq', value: 'x' }] },
      7,
    );
    expect(compiled.sql).toContain('$7');
    expect(compiled.sql).toContain('$8');
  });
});
