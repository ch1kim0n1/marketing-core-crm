// Saved-view names. The CRM views contract (create/list only) has no name
// field, so names the user types are remembered locally, keyed by view id.
// Every storage call is wrapped so a blocked store never breaks the screen.

const STORAGE_KEY = 'bc.crm-view-names.v1';

function store(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function readAll(): Record<string, string> {
  const session = store();
  if (!session) return {};
  try {
    const raw = session.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const names: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value) names[key] = value;
    }
    return names;
  } catch {
    return {};
  }
}

function writeAll(names: Record<string, string>): void {
  const session = store();
  if (!session) return;
  try {
    session.setItem(STORAGE_KEY, JSON.stringify(names));
  } catch {
    // Storage blocked or full; the name still shows for this session via the
    // fallback the caller keeps.
  }
}

export function viewName(id: string): string | null {
  return readAll()[id] ?? null;
}

export function saveViewName(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const names = readAll();
  names[id] = trimmed;
  writeAll(names);
}
