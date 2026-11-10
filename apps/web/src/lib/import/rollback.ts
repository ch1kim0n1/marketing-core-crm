'use client';

import { useCallback, useState } from 'react';

import { createApi, mutationHeaders, newIdempotencyKey } from '../api.ts';
import { extractApiError, type ApiErrorInfo } from '../wizard.ts';

export type ImportRollback = {
  import_id: string;
  archived: number;
  kept: number;
  rolled_back_at: string;
};

export type RollbackFailure = {
  ok: false;
  error: ApiErrorInfo;
  // True when the server answered 409: the import can no longer be undone.
  conflict: boolean;
};

export type RollbackOutcome = { ok: true; result: ImportRollback } | RollbackFailure;

// POST /v1/imports/{id}/rollback with a fresh Idempotency-Key per call, as the
// contract requires. A second call returns the first result server-side.
export async function rollbackImport(importId: string): Promise<RollbackOutcome> {
  const api = createApi();
  const result = await api.POST('/v1/imports/{id}/rollback', {
    params: {
      path: { id: importId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
  });
  if (result.error || !result.data) {
    const error = extractApiError(result.error);
    return { ok: false, error, conflict: result.response?.status === 409 || error.code === 'INVALID_IMPORT_STATE' };
  }
  return { ok: true, result: result.data.data as ImportRollback };
}

export type RollbackState =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; result: ImportRollback }
  | { phase: 'error'; error: ApiErrorInfo; conflict: boolean };

export function useImportRollback(importId: string) {
  const [state, setState] = useState<RollbackState>({ phase: 'idle' });
  const run = useCallback(async (): Promise<RollbackOutcome> => {
    setState({ phase: 'busy' });
    const outcome = await rollbackImport(importId);
    if (outcome.ok) {
      setState({ phase: 'done', result: outcome.result });
    } else {
      setState({ phase: 'error', error: outcome.error, conflict: outcome.conflict });
    }
    return outcome;
  }, [importId]);
  return { state, run, reset: () => setState({ phase: 'idle' }) };
}

export function rollbackMessage(result: ImportRollback): string {
  const archived = `${result.archived} record${result.archived === 1 ? '' : 's'}`;
  if (result.kept === 0) return `Archived ${archived}.`;
  return `Archived ${archived}. Kept ${result.kept} that you changed since.`;
}

export function rolledBackOn(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
