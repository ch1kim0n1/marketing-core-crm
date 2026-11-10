// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  bellPollDelayMs,
  BELL_POLL_ACTIVE_MS,
  BELL_POLL_IDLE_MS,
  FINISHED_IMPORT_STATES,
  importStateLabel,
  newlyFinishedImports,
  timeAgo,
  unreadImportCount,
} from '../src/lib/shell/bell.ts';
import type { ImportSummaryRow } from '../src/lib/shell/bell.ts';

function row(partial: Partial<ImportSummaryRow>): ImportSummaryRow {
  return {
    id: 'id',
    state: 'IMPORTING',
    filename: 'file.csv',
    size_bytes: 1,
    created_at: '2026-11-10T00:00:00.000Z',
    updated_at: '2026-11-10T00:00:00.000Z',
    rolled_back_at: null,
    ...partial,
  };
}

describe('importStateLabel', () => {
  it('uses plain words', () => {
    expect(importStateLabel('COMPLETE')).toBe('Done');
    expect(importStateLabel('NEEDS_REVIEW')).toBe('Needs your review');
    expect(importStateLabel('FAILED')).toBe('Failed');
    expect(importStateLabel('IMPORTING')).toBe('Importing');
    expect(importStateLabel('VALIDATING')).toBe('Importing');
  });
});

describe('bellPollDelayMs', () => {
  it('polls fast while open or active, slow otherwise', () => {
    expect(bellPollDelayMs(true, [])).toBe(BELL_POLL_ACTIVE_MS);
    expect(bellPollDelayMs(false, [row({ state: 'RECONCILING' })])).toBe(BELL_POLL_ACTIVE_MS);
    expect(bellPollDelayMs(false, [row({ state: 'COMPLETE' })])).toBe(BELL_POLL_IDLE_MS);
    expect(bellPollDelayMs(false, [])).toBe(BELL_POLL_IDLE_MS);
  });
});

describe('unreadImportCount', () => {
  const finished = row({ id: 'a', state: 'COMPLETE', updated_at: '2026-11-10T10:00:00.000Z' });
  const failed = row({ id: 'b', state: 'FAILED', updated_at: '2026-11-10T11:00:00.000Z' });
  const running = row({ id: 'c', state: 'IMPORTING', updated_at: '2026-11-10T12:00:00.000Z' });

  it('counts finished or failed jobs newer than last seen', () => {
    const rows = [finished, failed, running];
    expect(unreadImportCount(rows, null)).toBe(2);
    expect(unreadImportCount(rows, '2026-11-10T10:30:00.000Z')).toBe(1);
    expect(unreadImportCount(rows, '2026-11-10T12:00:00.000Z')).toBe(0);
  });

  it('finished states are the terminal job states', () => {
    expect(FINISHED_IMPORT_STATES.has('COMPLETE')).toBe(true);
    expect(FINISHED_IMPORT_STATES.has('FAILED')).toBe(true);
    expect(FINISHED_IMPORT_STATES.has('IMPORTING')).toBe(false);
  });
});

describe('newlyFinishedImports', () => {
  it('reports jobs that turned COMPLETE or FAILED', () => {
    const previous = new Map([
      ['a', 'IMPORTING'],
      ['b', 'IMPORTING'],
      ['c', 'VALIDATING'],
    ]);
    const rows = [
      row({ id: 'a', state: 'COMPLETE', filename: 'done.csv' }),
      row({ id: 'b', state: 'FAILED', filename: 'bad.csv' }),
      row({ id: 'c', state: 'VALIDATING', filename: 'wait.csv' }),
      row({ id: 'd', state: 'COMPLETE', filename: 'old.csv' }),
    ];
    expect(newlyFinishedImports(previous, rows)).toEqual(['done.csv', 'bad.csv']);
  });
});

describe('timeAgo', () => {
  it('formats relative times', () => {
    const now = Date.parse('2026-11-10T12:00:00.000Z');
    expect(timeAgo('2026-11-10T11:59:30.000Z', now)).toBe('just now');
    expect(timeAgo('2026-11-10T11:30:00.000Z', now)).toBe('30 min ago');
    expect(timeAgo('2026-11-10T09:00:00.000Z', now)).toBe('3 hr ago');
    expect(timeAgo('2026-11-08T12:00:00.000Z', now)).toBe('2 days ago');
    expect(timeAgo('not-a-date', now)).toBe('');
  });
});
