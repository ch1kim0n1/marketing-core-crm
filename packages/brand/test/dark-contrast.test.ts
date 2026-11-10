import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/tokens.css', 'utf8');
const block = css.slice(css.indexOf(":root[data-theme='dark']"));

function hex(name: string): string {
  const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  if (m === null) throw new Error(`dark block has no solid hex for --${name}`);
  return m[1] as string;
}
function lum(h: string): number {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
}
function ratio(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return ((x as number) + 0.05) / ((y as number) + 0.05);
}

describe('dark theme contrast (WCAG AA, 4.5 to 1 for text)', () => {
  const pairs: Array<[string, string, string]> = [
    ['bc-ink', 'bc-paper', 'ink on paper'],
    ['bc-ink', 'bc-surface', 'ink on surface'],
    ['bc-ink-soft', 'bc-surface-warm', 'soft ink on warm surface'],
    ['bc-muted', 'bc-paper', 'muted on paper'],
    ['bc-muted', 'bc-surface', 'muted on surface'],
    ['bc-faint', 'bc-paper', 'faint on paper'],
    ['bc-clay-text', 'bc-paper', 'link on paper'],
    ['bc-clay-text', 'bc-surface', 'link on surface'],
    ['bc-green', 'bc-surface', 'green on surface'],
    ['bc-red', 'bc-surface', 'red on surface'],
    ['bc-gold', 'bc-surface', 'gold on surface'],
  ];
  for (const [fg, bg, label] of pairs) {
    it(label, () => {
      expect(ratio(hex(fg), hex(bg))).toBeGreaterThanOrEqual(4.5);
    });
  }
  it('white text on the clay button fill', () => {
    expect(ratio('#ffffff', hex('bc-clay-9'))).toBeGreaterThanOrEqual(4.5);
  });
  it('white text on the red solid fill', () => {
    expect(ratio('#ffffff', '#c62333')).toBeGreaterThanOrEqual(4.5);
  });
});
