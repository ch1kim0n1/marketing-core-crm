import { describe, expect, it } from 'vitest';

import { planMigrations, stripTransactionControl, type AppliedMigration, type MigrationFile } from '../src/migrations/plan.ts';

function file(filename: string, sha256 = `sha-${filename}`): MigrationFile {
  return { filename, path: `/tmp/${filename}`, sha256 };
}

describe('planMigrations', () => {
  it('applies files in filename order regardless of input order', () => {
    const plan = planMigrations([file('0003_c.sql'), file('0001_a.sql'), file('0002_b.sql')], []);
    expect(plan.pending.map((f) => f.filename)).toEqual(['0001_a.sql', '0002_b.sql', '0003_c.sql']);
  });

  it('marks matching applied files as up to date and new files as pending', () => {
    const applied: AppliedMigration[] = [{ filename: '0001_a.sql', sha256: 'sha-0001_a.sql' }];
    const plan = planMigrations([file('0001_a.sql'), file('0002_b.sql')], applied);
    expect(plan.upToDate).toEqual(['0001_a.sql']);
    expect(plan.pending.map((f) => f.filename)).toEqual(['0002_b.sql']);
    expect(plan.drifted).toEqual([]);
  });

  it('detects sha256 drift on an already-applied file', () => {
    const applied: AppliedMigration[] = [{ filename: '0001_a.sql', sha256: 'old-sha' }];
    const plan = planMigrations([file('0001_a.sql', 'new-sha'), file('0002_b.sql')], applied);
    expect(plan.drifted).toEqual([
      { filename: '0001_a.sql', appliedSha256: 'old-sha', currentSha256: 'new-sha' },
    ]);
    expect(plan.pending.map((f) => f.filename)).toEqual(['0002_b.sql']);
    expect(plan.upToDate).toEqual([]);
  });

  it('returns an empty plan when everything is applied unchanged', () => {
    const applied: AppliedMigration[] = [
      { filename: '0001_a.sql', sha256: 'sha-0001_a.sql' },
      { filename: '0002_b.sql', sha256: 'sha-0002_b.sql' },
    ];
    const plan = planMigrations([file('0001_a.sql'), file('0002_b.sql')], applied);
    expect(plan.pending).toEqual([]);
    expect(plan.drifted).toEqual([]);
    expect(plan.upToDate).toEqual(['0001_a.sql', '0002_b.sql']);
  });
});

describe('stripTransactionControl', () => {
  it('removes standalone transaction statements but keeps function bodies', () => {
    const sql = [
      '-- comment',
      'BEGIN;',
      'CREATE TABLE t (id int);',
      'CREATE OR REPLACE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$',
      'BEGIN',
      '  RETURN NEW;',
      'END $$;',
      'COMMIT;',
      '-- trailing comment',
    ].join('\n');
    const stripped = stripTransactionControl(sql);
    expect(stripped).not.toMatch(/^BEGIN;/m);
    expect(stripped).not.toMatch(/^COMMIT;/m);
    expect(stripped).toContain('CREATE TABLE t (id int);');
    expect(stripped).toContain('\nBEGIN\n');
    expect(stripped).toContain('END $$;');
    expect(stripped).toContain('-- trailing comment');
  });

  it('removes START TRANSACTION, END and ROLLBACK lines case-insensitively', () => {
    const sql = 'start transaction;\nSELECT 1;\nrollback;\nend;\n';
    expect(stripTransactionControl(sql)).toBe('SELECT 1;\n');
  });
});
