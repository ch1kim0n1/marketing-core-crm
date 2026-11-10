// Resume-card helpers: which import counts as unfinished and which one the
// home page should offer to continue. Pure functions so they unit test
// without a DOM.

export const LAST_IMPORT_KEY = 'bc.lastImport';

export type LastImportRef = {
  id: string;
  filename?: string;
  savedAt: string;
};

export type ImportSummaryLike = {
  id: string;
  state: string;
  filename?: string;
  updated_at?: string;
  created_at?: string;
};

const TERMINAL_STATES = new Set(['COMPLETE', 'FAILED', 'CANCELLED']);

export function isUnfinishedImportState(state: string): boolean {
  return !TERMINAL_STATES.has(state);
}

export function rememberLastImport(ref: { id: string; filename?: string }): void {
  try {
    const value: LastImportRef = { id: ref.id, filename: ref.filename, savedAt: new Date().toISOString() };
    window.localStorage.setItem(LAST_IMPORT_KEY, JSON.stringify(value));
  } catch {
    // Storage blocked; the imports list still drives the resume card.
  }
}

export function readLastImport(): LastImportRef | null {
  try {
    const raw = window.localStorage.getItem(LAST_IMPORT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastImportRef>;
    return typeof parsed.id === 'string' && parsed.id.length > 0 ? (parsed as LastImportRef) : null;
  } catch {
    return null;
  }
}

// The list endpoint returns newest first, so the first unfinished row is the
// most recent one worth resuming.
export function firstUnfinished<T extends ImportSummaryLike>(summaries: readonly T[]): T | null {
  return summaries.find((item) => isUnfinishedImportState(item.state)) ?? null;
}

export function timeAgo(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return '';
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
