export interface MigrationFile {
  filename: string;
  path: string;
  sha256: string;
}

export interface AppliedMigration {
  filename: string;
  sha256: string;
}

export interface DriftedMigration {
  filename: string;
  appliedSha256: string;
  currentSha256: string;
}

export interface MigrationPlan {
  pending: MigrationFile[];
  drifted: DriftedMigration[];
  upToDate: string[];
}

// The semicolon is required so plpgsql body lines like a bare `BEGIN` survive;
// top-level transaction statements in migration files always carry one.
const TX_CONTROL_LINE = /^\s*(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK)\s*;\s*$/i;

// Migration files may carry their own BEGIN;/COMMIT; wrappers. The runner applies
// each file inside its own transaction (together with the schema_migrations row),
// so top-level transaction control statements are removed first. Statements inside
// dollar-quoted bodies (e.g. `END $$;`) do not match the whole-line pattern.
export function stripTransactionControl(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !TX_CONTROL_LINE.test(line))
    .join('\n');
}

export function planMigrations(
  files: MigrationFile[],
  applied: AppliedMigration[],
): MigrationPlan {
  const appliedByName = new Map(applied.map((a) => [a.filename, a.sha256]));
  const sorted = [...files].sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  const pending: MigrationFile[] = [];
  const drifted: DriftedMigration[] = [];
  const upToDate: string[] = [];
  for (const file of sorted) {
    const recorded = appliedByName.get(file.filename);
    if (recorded === undefined) {
      pending.push(file);
    } else if (recorded !== file.sha256) {
      drifted.push({
        filename: file.filename,
        appliedSha256: recorded,
        currentSha256: file.sha256,
      });
    } else {
      upToDate.push(file.filename);
    }
  }
  return { pending, drifted, upToDate };
}
