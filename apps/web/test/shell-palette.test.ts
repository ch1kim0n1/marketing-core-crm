// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  filterPaletteItems,
  matchesQuery,
  PALETTE_RECENTS_KEY,
  PALETTE_RECENTS_MAX,
  pushPaletteRecent,
  readPaletteRecents,
} from '../src/lib/shell/palette.ts';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    map,
  };
}

describe('matchesQuery', () => {
  it('matches case-insensitive substrings', () => {
    expect(matchesQuery('Go to Pipeline', 'pipe')).toBe(true);
    expect(matchesQuery('Go to Pipeline', 'PIPE LINE')).toBe(true);
    expect(matchesQuery('Go to Pipeline', 'seg')).toBe(false);
  });

  it('requires every word to match', () => {
    expect(matchesQuery('Switch to dark mode', 'dark mode')).toBe(true);
    expect(matchesQuery('Switch to dark mode', 'dark light')).toBe(false);
  });

  it('matches everything on an empty query', () => {
    expect(matchesQuery('anything', '')).toBe(true);
    expect(matchesQuery('anything', '   ')).toBe(true);
  });
});

describe('filterPaletteItems', () => {
  const items = [
    { id: 'a', label: 'Go to Pipeline' },
    { id: 'b', label: 'Replay the tour', keywords: 'onboarding intro' },
  ];

  it('filters by label and keywords', () => {
    expect(filterPaletteItems(items, 'pipeline').map((i) => i.id)).toEqual(['a']);
    expect(filterPaletteItems(items, 'intro').map((i) => i.id)).toEqual(['b']);
    expect(filterPaletteItems(items, '')).toHaveLength(2);
  });
});

describe('palette recents', () => {
  it('reads an empty list without storage', () => {
    expect(readPaletteRecents(null)).toEqual([]);
  });

  it('returns empty on corrupt data and blocked storage', () => {
    const storage = memoryStorage();
    storage.setItem(PALETTE_RECENTS_KEY, '{not json');
    expect(readPaletteRecents(storage)).toEqual([]);
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {},
    };
    expect(readPaletteRecents(blocked)).toEqual([]);
    expect(pushPaletteRecent('x', blocked)).toEqual(['x']);
  });

  it('moves the newest choice to the front and caps the list', () => {
    const storage = memoryStorage();
    pushPaletteRecent('a', storage);
    pushPaletteRecent('b', storage);
    pushPaletteRecent('a', storage);
    expect(readPaletteRecents(storage)).toEqual(['a', 'b']);
    for (let i = 0; i < PALETTE_RECENTS_MAX + 3; i += 1) pushPaletteRecent(`id-${i}`, storage);
    const recents = readPaletteRecents(storage);
    expect(recents).toHaveLength(PALETTE_RECENTS_MAX);
    expect(recents[0]).toBe(`id-${PALETTE_RECENTS_MAX + 2}`);
  });
});
