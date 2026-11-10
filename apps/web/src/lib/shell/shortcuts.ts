// Single source for every keyboard shortcut in the app shell. The shortcut
// sheet, the command palette hints and the global key handler all read this
// file so they cannot drift apart.

export type ShortcutGroup = 'go' | 'search' | 'tables' | 'general';

export type ShortcutEntry = {
  id: string;
  group: ShortcutGroup;
  label: string;
  // Keys shown with KbdCombo. "Mod" renders as Cmd on Apple platforms.
  keys: readonly string[];
  // Lowercase key sequence for global chords, for example ['g', 'w'].
  chord?: readonly string[];
  // Navigation target for "go to" entries.
  href?: string;
};

export const SHORTCUT_GROUP_LABELS: Record<ShortcutGroup, string> = {
  go: 'Go to',
  search: 'Search',
  tables: 'Tables',
  general: 'General',
};

export const SHORTCUTS: readonly ShortcutEntry[] = [
  { id: 'go-workspace', group: 'go', label: 'Go to Workspace', keys: ['G', 'W'], chord: ['g', 'w'], href: '/workspace' },
  { id: 'go-pipeline', group: 'go', label: 'Go to Pipeline', keys: ['G', 'P'], chord: ['g', 'p'], href: '/pipeline' },
  { id: 'go-segments', group: 'go', label: 'Go to Segments', keys: ['G', 'S'], chord: ['g', 's'], href: '/segments' },
  { id: 'go-campaigns', group: 'go', label: 'Go to Campaigns', keys: ['G', 'C'], chord: ['g', 'c'], href: '/campaigns' },
  { id: 'go-ask', group: 'go', label: 'Go to Ask', keys: ['G', 'A'], chord: ['g', 'a'], href: '/ask' },
  { id: 'go-import', group: 'go', label: 'Go to Import', keys: ['G', 'I'], chord: ['g', 'i'], href: '/' },
  { id: 'search-records', group: 'search', label: 'Search records', keys: ['/'] },
  { id: 'command-palette', group: 'search', label: 'Command palette', keys: ['Mod', 'K'] },
  { id: 'table-previous', group: 'tables', label: 'Previous row', keys: ['ArrowUp'] },
  { id: 'table-next', group: 'tables', label: 'Next row', keys: ['ArrowDown'] },
  { id: 'table-open', group: 'tables', label: 'Open selected row', keys: ['Enter'] },
  { id: 'shortcut-sheet', group: 'general', label: 'Keyboard shortcuts', keys: ['?'] },
  { id: 'close-overlay', group: 'general', label: 'Close dialog or menu', keys: ['Escape'] },
];

export function shortcutById(id: string): ShortcutEntry | undefined {
  return SHORTCUTS.find((entry) => entry.id === id);
}

export function shortcutsInGroup(group: ShortcutGroup): ShortcutEntry[] {
  return SHORTCUTS.filter((entry) => entry.group === group);
}

// True when the event target is a field where typed characters must not
// trigger shell shortcuts.
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.closest('[contenteditable]:not([contenteditable="false"])') !== null) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const role = target.getAttribute('role');
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

export const CHORD_TIMEOUT_MS = 1200;

type PendingChord = { entry: ShortcutEntry; rest: readonly string[] };

// Tracks two-key "go to" chords such as G then P. feed() returns the matched
// entry once the full sequence arrives, null while a chord is pending or when
// the key starts nothing. A pending chord expires after timeoutMs.
export function createChordMatcher(timeoutMs: number = CHORD_TIMEOUT_MS) {
  let pending: PendingChord[] | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const reset = () => {
    pending = null;
    clearTimer();
  };
  const armTimer = () => {
    clearTimer();
    timer = setTimeout(reset, timeoutMs);
  };
  const start = (key: string): ShortcutEntry | null => {
    const matches = SHORTCUTS.filter((entry) => entry.chord?.[0] === key);
    if (matches.length === 0) return null;
    const single = matches.find((entry) => entry.chord?.length === 1);
    if (single) return single;
    pending = matches.map((entry) => ({ entry, rest: entry.chord!.slice(1) }));
    armTimer();
    return null;
  };

  return {
    reset,
    feed(rawKey: string): ShortcutEntry | null {
      const key = rawKey.toLowerCase();
      if (pending === null) return start(key);
      const matched = pending.filter((item) => item.rest[0] === key);
      reset();
      if (matched.length === 0) return start(key);
      const done = matched.find((item) => item.rest.length === 1);
      if (done) return done.entry;
      pending = matched.map((item) => ({ entry: item.entry, rest: item.rest.slice(1) }));
      armTimer();
      return null;
    },
  };
}
