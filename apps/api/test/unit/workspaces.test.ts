import { describe, expect, it } from 'vitest';

import { parseWorkspaceCreate } from '../../src/workspaces.ts';

describe('parseWorkspaceCreate', () => {
  it('trims and collapses spaces', () => {
    expect(parseWorkspaceCreate({ name: '  Acme   Studio ' })).toEqual({ name: 'Acme Studio' });
  });
  it('accepts 80 characters and rejects 81', () => {
    expect(parseWorkspaceCreate({ name: 'a'.repeat(80) }).name).toHaveLength(80);
    expect(() => parseWorkspaceCreate({ name: 'a'.repeat(81) })).toThrow();
  });
  it('counts code points, not UTF-16 units', () => {
    expect(parseWorkspaceCreate({ name: '😀'.repeat(80) }).name).toBe('😀'.repeat(80));
  });
  it('rejects empty, blank, control characters, non-strings and extra fields', () => {
    for (const body of [{ name: '' }, { name: '   ' }, { name: 'a\u0000b' }, { name: 5 }, {}, { name: 'ok', tenant_id: 'x' }, [], null]) {
      expect(() => parseWorkspaceCreate(body), JSON.stringify(body)).toThrow();
    }
  });
});
