import { describe, expect, it } from 'vitest';

import { STARTER_PLAYBOOKS } from '../src/playbooks.ts';

describe('starter playbooks', () => {
  it('has twelve playbooks with unique, valid keys and 1 to 20 steps each', () => {
    expect(STARTER_PLAYBOOKS).toHaveLength(12);
    const keys = STARTER_PLAYBOOKS.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const playbook of STARTER_PLAYBOOKS) {
      expect(playbook.key).toMatch(/^[a-z][a-z0-9-]{1,59}$/);
      expect(playbook.title.length).toBeGreaterThan(0);
      expect(playbook.title.length).toBeLessThanOrEqual(120);
      expect(playbook.description.length).toBeLessThanOrEqual(500);
      expect(playbook.steps.length).toBeGreaterThanOrEqual(1);
      expect(playbook.steps.length).toBeLessThanOrEqual(20);
      for (const step of playbook.steps) expect(step.title.length).toBeGreaterThan(0);
    }
  });

  it('follows the writing rules: no em dashes and no emojis', () => {
    const text = JSON.stringify(STARTER_PLAYBOOKS);
    expect(text).not.toContain('—');
    expect(/\p{Extended_Pictographic}/u.test(text)).toBe(false);
  });
});
