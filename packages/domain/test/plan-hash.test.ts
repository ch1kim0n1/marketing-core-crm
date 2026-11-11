import { describe, expect, it } from 'vitest';

import { hashPlanSteps } from '../src/index.ts';

describe('hashPlanSteps', () => {
  it('ignores key order and changes when any value changes', () => {
    const a = [{ type: 'object.update', object_id: 'x', patch: { a: 1, b: 2 }, expected_version: 1 }];
    const b = [{ expected_version: 1, patch: { b: 2, a: 1 }, object_id: 'x', type: 'object.update' }];
    expect(hashPlanSteps(a)).toBe(hashPlanSteps(b));
    expect(hashPlanSteps(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashPlanSteps(a)).not.toBe(hashPlanSteps([{ ...a[0], patch: { a: 1, b: 3 } }]));
  });

  it('keeps step order significant', () => {
    expect(hashPlanSteps([1, 2])).not.toBe(hashPlanSteps([2, 1]));
  });
});
