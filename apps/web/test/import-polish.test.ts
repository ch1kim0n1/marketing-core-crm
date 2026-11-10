import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  firstUnfinished,
  isUnfinishedImportState,
  LAST_IMPORT_KEY,
  readLastImport,
  rememberLastImport,
  timeAgo,
} from '../src/lib/import/resume.ts';
import { duplicateHeadline, duplicateNotice } from '../src/lib/import/duplicates.ts';
import { rollbackMessage, rolledBackOn, rollbackImport } from '../src/lib/import/rollback.ts';
import { errorDetailsText, type ApiErrorInfo, type ValidationView } from '../src/lib/wizard.ts';

const postMock = vi.fn();

vi.mock('../src/lib/api.ts', () => ({
  createApi: () => ({ POST: postMock, GET: vi.fn() }),
  mutationHeaders: async () => ({}),
  newIdempotencyKey: () => 'test-idem-key',
  sessionHeaders: async () => ({}),
  sha256Hex: async () => 'hash',
}));

describe('resume helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('treats only COMPLETE, FAILED and CANCELLED as finished', () => {
    expect(isUnfinishedImportState('AWAITING_APPROVAL')).toBe(true);
    expect(isUnfinishedImportState('IMPORTING')).toBe(true);
    expect(isUnfinishedImportState('RECONCILING')).toBe(true);
    expect(isUnfinishedImportState('COMPLETE')).toBe(false);
    expect(isUnfinishedImportState('FAILED')).toBe(false);
    expect(isUnfinishedImportState('CANCELLED')).toBe(false);
  });

  it('picks the first unfinished summary from a newest-first list', () => {
    const summaries = [
      { id: 'a', state: 'COMPLETE' },
      { id: 'b', state: 'AWAITING_APPROVAL' },
      { id: 'c', state: 'VALIDATING' },
    ];
    expect(firstUnfinished(summaries)?.id).toBe('b');
    expect(firstUnfinished([{ id: 'a', state: 'FAILED' }])).toBeNull();
  });

  it('remembers and reads back the last import id', () => {
    rememberLastImport({ id: 'imp-1', filename: 'contacts.csv' });
    const stored = readLastImport();
    expect(stored?.id).toBe('imp-1');
    expect(stored?.filename).toBe('contacts.csv');
    expect(window.localStorage.getItem(LAST_IMPORT_KEY)).toContain('imp-1');
    window.localStorage.setItem(LAST_IMPORT_KEY, 'not json');
    expect(readLastImport()).toBeNull();
  });

  it('formats relative time in plain words', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    expect(timeAgo('2026-01-01T11:59:30Z', now)).toBe('just now');
    expect(timeAgo('2026-01-01T11:30:00Z', now)).toBe('30 minutes ago');
    expect(timeAgo('2026-01-01T09:00:00Z', now)).toBe('3 hours ago');
    expect(timeAgo('2025-12-30T12:00:00Z', now)).toBe('2 days ago');
    expect(timeAgo(undefined, now)).toBe('');
    expect(timeAgo('not a date', now)).toBe('');
  });
});

function validationWith(errors: unknown[], warnings: string[] = []): ValidationView {
  return {
    id: 'val-1',
    validation_hash: 'vh',
    status: 'WARNINGS',
    parsed: 10,
    valid: 8,
    quarantined: 2,
    skipped: 0,
    unresolved_relations: 0,
    warnings,
    errors,
  } as unknown as ValidationView;
}

describe('duplicate notice', () => {
  const dupError = {
    table_key: 'contacts',
    row_number: 4,
    error_code: 'DUPLICATE_KEY',
    field: 'email',
    remediation: 'Two rows share the same email.',
  };

  it('counts DUPLICATE_KEY row errors and caps examples at five', () => {
    const errors = Array.from({ length: 7 }, (_, index) => ({ ...dupError, row_number: index + 2 }));
    const notice = duplicateNotice(validationWith(errors), null);
    expect(notice.duplicateRows).toBe(7);
    expect(notice.examples).toHaveLength(5);
    expect(notice.examples[0]).toMatchObject({ tableKey: 'contacts', rowNumber: 2, field: 'email' });
    expect(duplicateHeadline(notice)).toBe('7 rows look like records you already have.');
  });

  it('ignores other error codes', () => {
    const notice = duplicateNotice(
      validationWith([{ ...dupError, error_code: 'MISSING_REQUIRED_FIELD' }]),
      null,
    );
    expect(notice.duplicateRows).toBe(0);
    expect(notice.priorImport).toBe(false);
  });

  it('flags a prior import via prior_import_id or DUPLICATE_ARTIFACT', () => {
    expect(duplicateNotice(validationWith([]), 'imp-9').priorImport).toBe(true);
    expect(duplicateNotice(validationWith([], []), null).priorImport).toBe(false);
    expect(
      duplicateNotice(validationWith([], ['DUPLICATE_ARTIFACT']), null).priorImport,
    ).toBe(true);
    expect(duplicateHeadline(duplicateNotice(validationWith([]), 'imp-9'))).toBe(
      'This file matches an import you ran before.',
    );
  });
});

describe('rollback helpers', () => {
  it('formats the plain-words result', () => {
    expect(
      rollbackMessage({ import_id: 'i', archived: 118, kept: 2, rolled_back_at: '2026-01-01T00:00:00Z' }),
    ).toBe('Archived 118 records. Kept 2 that you changed since.');
    expect(
      rollbackMessage({ import_id: 'i', archived: 1, kept: 0, rolled_back_at: '2026-01-01T00:00:00Z' }),
    ).toBe('Archived 1 record.');
  });

  it('formats the rolled back date and tolerates bad input', () => {
    expect(rolledBackOn('2026-03-04T10:00:00Z')).not.toBe('');
    expect(rolledBackOn('not a date')).toBe('');
  });

  it('posts rollback with a fresh idempotency key and returns the result', async () => {
    postMock.mockResolvedValueOnce({
      data: { data: { import_id: 'imp-1', archived: 3, kept: 1, rolled_back_at: '2026-01-01T00:00:00Z' } },
      response: { status: 200 },
    });
    const outcome = await rollbackImport('imp-1');
    expect(outcome).toEqual({
      ok: true,
      result: { import_id: 'imp-1', archived: 3, kept: 1, rolled_back_at: '2026-01-01T00:00:00Z' },
    });
    expect(postMock).toHaveBeenCalledWith(
      '/v1/imports/{id}/rollback',
      expect.objectContaining({ params: expect.objectContaining({ path: { id: 'imp-1' } }) }),
    );
  });

  it('marks 409 responses as conflicts', async () => {
    postMock.mockResolvedValueOnce({
      error: { error: { code: 'INVALID_IMPORT_STATE', message: 'Only a completed import can be undone.', request_id: 'r1' } },
      response: { status: 409 },
    });
    const outcome = await rollbackImport('imp-2');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.conflict).toBe(true);
      expect(outcome.error.code).toBe('INVALID_IMPORT_STATE');
      expect(outcome.error.requestId).toBe('r1');
    }
  });
});

describe('error details for copy', () => {
  it('includes the request id and error code, never a stack', () => {
    const info: ApiErrorInfo = { code: 'INVALID_IMPORT_STATE', message: 'Nope.', requestId: 'req-42' };
    const text = errorDetailsText(info);
    expect(text).toContain('INVALID_IMPORT_STATE');
    expect(text).toContain('req-42');
    expect(text).not.toContain('at ');
  });
});
