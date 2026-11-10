// Pure helpers for the notification bell (#12): import state labels, the
// unread badge count and the polling decision.

export type ImportSummaryRow = {
  id: string;
  state: string;
  filename: string;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  rolled_back_at: string | null;
};

// States where the worker is still moving the import forward.
export const ACTIVE_IMPORT_STATES = new Set([
  'IMPORTING',
  'VALIDATING',
  'SCANNING',
  'RECONCILING',
  'UPLOADING',
]);

// States that count toward the "finished or failed" badge.
export const FINISHED_IMPORT_STATES = new Set(['COMPLETE', 'FAILED', 'NEEDS_REVIEW']);

export const BELL_LAST_SEEN_KEY = 'bc.bell.lastSeen';
export const BELL_POLL_ACTIVE_MS = 5_000;
export const BELL_POLL_IDLE_MS = 30_000;

export function importStateLabel(state: string): string {
  switch (state) {
    case 'COMPLETE':
      return 'Done';
    case 'NEEDS_REVIEW':
      return 'Needs your review';
    case 'FAILED':
      return 'Failed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'CANCEL_REQUESTED':
      return 'Cancelling';
    default:
      return 'Importing';
  }
}

export function hasActiveImport(rows: readonly ImportSummaryRow[]): boolean {
  return rows.some((row) => ACTIVE_IMPORT_STATES.has(row.state));
}

// Fast polling while the panel is open or a job is still running, slow
// otherwise.
export function bellPollDelayMs(panelOpen: boolean, rows: readonly ImportSummaryRow[]): number {
  return panelOpen || hasActiveImport(rows) ? BELL_POLL_ACTIVE_MS : BELL_POLL_IDLE_MS;
}

// Finished or failed jobs updated after the person last opened the panel.
export function unreadImportCount(
  rows: readonly ImportSummaryRow[],
  lastSeenIso: string | null,
): number {
  const since = lastSeenIso === null ? Number.NEGATIVE_INFINITY : Date.parse(lastSeenIso);
  if (Number.isNaN(since)) return 0;
  return rows.filter(
    (row) =>
      FINISHED_IMPORT_STATES.has(row.state) &&
      Date.parse(row.updated_at) > since,
  ).length;
}

// Filenames of jobs that just turned COMPLETE or FAILED since the previous
// poll, used for the polite "Import finished" announcement.
export function newlyFinishedImports(
  previous: ReadonlyMap<string, string>,
  rows: readonly ImportSummaryRow[],
): string[] {
  const names: string[] = [];
  for (const row of rows) {
    const before = previous.get(row.id);
    // A job first seen already finished is not a transition.
    if (before === undefined) continue;
    const turned =
      (row.state === 'COMPLETE' || row.state === 'FAILED') && before !== row.state;
    if (turned) names.push(row.filename);
  }
  return names;
}

export function timeAgo(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
