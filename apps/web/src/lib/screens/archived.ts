// Client mirror of the mock archive store. The MSW handlers in
// mocks/handlers-screens.ts record archived object ids here so list screens
// can hide them; the real API filters archived records itself, so in live
// mode this set simply stays empty. Backed by sessionStorage so an archive
// survives a reload inside the same tab.

const STORAGE_KEY = 'bc.archived-objects.v1';

let cache: Set<string> | null = null;
let version = 0;
const listeners = new Set<() => void>();

function store(): Storage | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage;
  } catch {
    return null;
  }
}

function load(): Set<string> {
  if (cache) return cache;
  cache = new Set();
  const session = store();
  if (session) {
    try {
      const raw = session.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string') cache.add(id);
        }
      }
    } catch {
      // Corrupt or blocked storage starts empty.
    }
  }
  return cache;
}

function persist(): void {
  const session = store();
  if (!session) return;
  try {
    session.setItem(STORAGE_KEY, JSON.stringify([...load()]));
  } catch {
    // Storage blocked or full; the in-memory set still applies.
  }
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function getArchivedIds(): ReadonlySet<string> {
  return load();
}

export function isObjectArchived(id: string): boolean {
  return load().has(id);
}

export function markObjectsArchived(ids: Iterable<string>): void {
  const set = load();
  let changed = false;
  for (const id of ids) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (changed) {
    persist();
    notify();
  }
}

export function restoreArchivedObjects(ids: Iterable<string>): void {
  const set = load();
  let changed = false;
  for (const id of ids) {
    if (set.delete(id)) changed = true;
  }
  if (changed) {
    persist();
    notify();
  }
}

// useSyncExternalStore glue: the version bumps whenever the set changes.
export function subscribeArchivedObjects(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function archivedObjectsVersion(): number {
  return version;
}

// Test hook: clears the overlay without touching the rest of the mock state.
export function resetArchivedObjects(): void {
  cache = new Set();
  const session = store();
  if (session) {
    try {
      session.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  notify();
}
