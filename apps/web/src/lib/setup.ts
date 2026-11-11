import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import {
  listConnectorRuns,
  syncConnector,
  SYNC_POLL_MS,
  type ConnectorProvider,
  type ConnectorSyncRun,
} from './connectors.ts';
import { apiError } from './screens/errors.ts';
import { startImport } from './useImport.ts';

// Client helpers for the M11d one-click setup run (contract v16). The browser
// creates the imports through the normal upload and connector sync calls,
// then hands their ids to POST /v1/setup/runs. From there the server drives
// each import; this file only reads progress and asks for undo.

export type Schema = components['schemas'];
export type SetupRun = Schema['SetupRun'];
export type SetupItem = Schema['SetupItem'];
export type SetupRunState = SetupRun['state'];
export type SetupItemStatus = SetupItem['status'];
export type SetupSuggestion = Schema['SetupSuggestion'];

export const SETUP_POLL_MS = 2000;
export const SETUP_MAX_IMPORTS = 10;
export const SETUP_MAX_FILES = 10;
// Each provider sync lands one import per table in the mock and the real
// worker: contacts, companies and deals.
export const SETUP_IMPORTS_PER_PROVIDER = 3;

// ------------------------------------------------------------------ reads

export async function listSetupRuns(limit = 10): Promise<SetupRun[]> {
  const api = createApi();
  const result = await api.GET('/v1/setup/runs', {
    params: { query: { limit }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getSetupRun(id: string): Promise<SetupRun> {
  const api = createApi();
  const result = await api.GET('/v1/setup/runs/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createSetupRun(importIds: string[]): Promise<SetupRun> {
  const api = createApi();
  const result = await api.POST('/v1/setup/runs', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: { import_ids: importIds },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function undoSetupRun(id: string): Promise<SetupRun> {
  const api = createApi();
  const result = await api.POST('/v1/setup/runs/{id}/undo', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ------------------------------------------------------- one-click driver

export type SetupStage = 'files' | 'sync' | 'run';

export type OneClickSetupInput = {
  files: File[];
  providers: ConnectorProvider[];
  // Injectable for tests; production callers leave the defaults.
  pollMs?: number;
  syncTimeoutMs?: number;
  onStage?: (stage: SetupStage) => void;
};

export type OneClickSetupResult =
  | { ok: true; run: SetupRun }
  | { ok: false; stage: SetupStage; message: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function importIdsFromSync(run: ConnectorSyncRun): string[] {
  return Object.values(run.tables ?? {})
    .map((table) => table.import_id)
    .filter((id): id is string => typeof id === 'string' && id !== '');
}

// Waits for one sync run to leave QUEUED/RUNNING. Returns the finished run,
// or null on timeout. Throws nothing; the caller reads run.state.
export async function waitForSyncRun(
  provider: ConnectorProvider,
  runId: string,
  options: { pollMs?: number; timeoutMs?: number } = {},
): Promise<ConnectorSyncRun | null> {
  const pollMs = options.pollMs ?? SYNC_POLL_MS;
  const timeoutMs = options.timeoutMs ?? 90_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const runs = await listConnectorRuns(provider, 10);
    const run = runs.find((item) => item.id === runId) ?? null;
    if (run && run.state !== 'QUEUED' && run.state !== 'RUNNING') return run;
    if (Date.now() >= deadline) return run;
    await sleep(pollMs);
  }
}

// Creates the file imports, waits for the provider syncs, then creates the
// setup run. Never throws: every failure comes back with the stage it hit so
// the screen can say what to fix and offer a retry.
export async function runOneClickSetup(input: OneClickSetupInput): Promise<OneClickSetupResult> {
  const stage = (value: SetupStage) => input.onStage?.(value);
  const importIds: string[] = [];
  stage('files');
  for (const file of input.files) {
    const started = await startImport({
      filename: file.name,
      sizeBytes: file.size,
      file,
    });
    if (!started.ok) {
      return { ok: false, stage: 'files', message: started.error.message };
    }
    importIds.push(started.importId);
  }

  stage('sync');
  for (const provider of input.providers) {
    let queued: ConnectorSyncRun;
    try {
      queued = await syncConnector(provider);
    } catch (error) {
      return { ok: false, stage: 'sync', message: apiError(error).message };
    }
    let finished: ConnectorSyncRun | null;
    try {
      finished = await waitForSyncRun(provider, queued.id, {
        pollMs: input.pollMs,
        timeoutMs: input.syncTimeoutMs,
      });
    } catch (error) {
      return { ok: false, stage: 'sync', message: apiError(error).message };
    }
    if (!finished || finished.state === 'QUEUED' || finished.state === 'RUNNING') {
      return { ok: false, stage: 'sync', message: 'The sync did not finish in time. Try again.' };
    }
    if (finished.state === 'FAILED') {
      return {
        ok: false,
        stage: 'sync',
        message: finished.error ?? 'The sync failed. Check the connection and try again.',
      };
    }
    importIds.push(...importIdsFromSync(finished));
  }

  stage('run');
  const uniqueIds = [...new Set(importIds)];
  if (uniqueIds.length === 0) {
    return { ok: false, stage: 'run', message: 'Pick at least one file or provider first.' };
  }
  if (uniqueIds.length > SETUP_MAX_IMPORTS) {
    return {
      ok: false,
      stage: 'run',
      message: `One setup run takes up to ${SETUP_MAX_IMPORTS} imports. Remove a file or untick a provider.`,
    };
  }
  try {
    const run = await createSetupRun(uniqueIds);
    return { ok: true, run };
  } catch (error) {
    return { ok: false, stage: 'run', message: apiError(error).message };
  }
}

// ------------------------------------------------------------------ labels

export function setupItemStatusLabel(status: SetupItemStatus): string {
  switch (status) {
    case 'working':
      return 'Working';
    case 'needs_review':
      return 'Needs your eyes';
    case 'complete':
      return 'Complete';
    case 'failed':
      return 'Failed';
    case 'undone':
      return 'Undone';
  }
}

export function setupRunStateLabel(state: SetupRunState): string {
  switch (state) {
    case 'RUNNING':
      return 'Working';
    case 'NEEDS_REVIEW':
      return 'Needs your eyes';
    case 'DONE':
      return 'Done';
    case 'FAILED':
      return 'Failed';
    case 'UNDONE':
      return 'Undone';
  }
}

export function setupSourceLabel(source: SetupItem['source']): string {
  switch (source) {
    case 'file':
      return 'File';
    case 'hubspot':
      return 'HubSpot';
    case 'pipedrive':
      return 'Pipedrive';
  }
}

export { recordTypeLabel } from './crm.ts';

export function formatRunTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
