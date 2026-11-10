// Pure helpers for the command palette (#4): text matching and the recent
// choices list kept in localStorage.

export type PaletteItem = {
  id: string;
  label: string;
  keywords?: string;
};

// Case-insensitive substring match over words: every word of the query must
// appear somewhere in the haystack.
export function matchesQuery(haystack: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = haystack.toLowerCase();
  return words.every((word) => text.includes(word));
}

export function filterPaletteItems<T extends PaletteItem>(items: readonly T[], query: string): T[] {
  const q = query.trim();
  if (!q) return [...items];
  return items.filter((item) => matchesQuery(`${item.label} ${item.keywords ?? ''}`, q));
}

export const PALETTE_RECENTS_KEY = 'bc.palette.recent';
export const PALETTE_RECENTS_MAX = 5;

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readPaletteRecents(storage: StorageLike | null = defaultStorage()): string[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(PALETTE_RECENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string').slice(0, PALETTE_RECENTS_MAX);
  } catch {
    return [];
  }
}

// Returns the updated list with id moved to the front, capped at the max.
export function pushPaletteRecent(id: string, storage: StorageLike | null = defaultStorage()): string[] {
  const next = [id, ...readPaletteRecents(storage).filter((item) => item !== id)].slice(0, PALETTE_RECENTS_MAX);
  if (storage !== null) {
    try {
      storage.setItem(PALETTE_RECENTS_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked: recents just will not persist.
    }
  }
  return next;
}
