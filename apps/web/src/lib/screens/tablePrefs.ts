// Table preferences (visible columns and density) remembered per table in
// localStorage. Every storage call is wrapped so a blocked or full store
// never breaks the table; the in-memory value still applies for the session.

export type TableDensity = 'comfortable' | 'compact';

export type TablePrefs = {
  columns: string[] | null;
  density: TableDensity;
};

function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function columnsKey(tableKey: string): string {
  return `bc.table.${tableKey}.columns`;
}

export function densityKey(tableKey: string): string {
  return `bc.table.${tableKey}.density`;
}

export function readStoredColumns(tableKey: string): string[] | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(columnsKey(tableKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const columns = parsed.filter((item): item is string => typeof item === 'string');
    return columns.length > 0 ? columns : null;
  } catch {
    return null;
  }
}

export function writeStoredColumns(tableKey: string, columns: string[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(columnsKey(tableKey), JSON.stringify(columns));
  } catch {
    // Storage blocked or full; the choice still applies on screen.
  }
}

export function readStoredDensity(tableKey: string): TableDensity {
  const store = storage();
  if (!store) return 'comfortable';
  try {
    return store.getItem(densityKey(tableKey)) === 'compact' ? 'compact' : 'comfortable';
  } catch {
    return 'comfortable';
  }
}

export function writeStoredDensity(tableKey: string, density: TableDensity): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(densityKey(tableKey), density);
  } catch {
    // Storage blocked or full; the choice still applies on screen.
  }
}

export function loadTablePrefs(tableKey: string): TablePrefs {
  return { columns: readStoredColumns(tableKey), density: readStoredDensity(tableKey) };
}

export function saveTablePrefs(tableKey: string, prefs: TablePrefs): void {
  if (prefs.columns === null) {
    const store = storage();
    if (store) {
      try {
        store.removeItem(columnsKey(tableKey));
      } catch {
        // ignore
      }
    }
  } else {
    writeStoredColumns(tableKey, prefs.columns);
  }
  writeStoredDensity(tableKey, prefs.density);
}
