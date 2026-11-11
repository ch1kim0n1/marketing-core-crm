import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { apiError } from './screens/errors.ts';

// Client helpers for the M11d playbook surface (contract v16). Playbooks are
// reusable checklists; a run snapshots the steps when it starts on a record.

export type Schema = components['schemas'];
export type Playbook = Schema['Playbook'];
export type PlaybookRun = Schema['PlaybookRun'];
export type PlaybookRunStep = Schema['PlaybookRunStep'];
export type PlaybookRunState = PlaybookRun['state'];
export type PlaybookAppliesTo = Playbook['applies_to'];
export type PlaybookStepInput = { title: string; detail?: string };

export const STARTER_PLAYBOOK_TOTAL = 12;

const PLAYBOOK_KEY_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;

// ------------------------------------------------------------------ reads

export async function listPlaybooks(includeArchived = false): Promise<Playbook[]> {
  const api = createApi();
  const result = await api.GET('/v1/playbooks', {
    params: { query: { include_archived: includeArchived }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listPlaybookRuns(query: {
  object_id?: string;
  state?: PlaybookRunState;
  mine?: boolean;
  limit?: number;
  cursor?: string;
} = {}): Promise<{ data: PlaybookRun[]; nextCursor: string | null }> {
  const api = createApi();
  const result = await api.GET('/v1/playbook-runs', {
    params: {
      query: {
        ...(query.object_id ? { object_id: query.object_id } : {}),
        ...(query.state ? { state: query.state } : {}),
        ...(query.mine ? { mine: true } : {}),
        ...(query.limit ? { limit: query.limit } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      },
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return { data: result.data.data, nextCursor: result.data.meta.next_cursor ?? null };
}

// ------------------------------------------------------------------ writes

export async function createPlaybook(input: {
  key: string;
  title: string;
  description?: string;
  applies_to?: PlaybookAppliesTo;
  steps: PlaybookStepInput[];
}): Promise<Playbook> {
  const api = createApi();
  const result = await api.POST('/v1/playbooks', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: {
      key: input.key,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      applies_to: input.applies_to ?? null,
      steps: input.steps,
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function updatePlaybook(
  id: string,
  patch: { title?: string; description?: string; steps?: PlaybookStepInput[]; archived?: boolean },
): Promise<Playbook> {
  const api = createApi();
  const result = await api.PATCH('/v1/playbooks/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
    body: patch,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function installStarterPlaybooks(): Promise<{ installed: number; total: number }> {
  const api = createApi();
  const result = await api.POST('/v1/playbooks/starters', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function startPlaybookRun(
  playbookId: string,
  input: { object_id: string; due_at?: string | null },
): Promise<PlaybookRun> {
  const api = createApi();
  const result = await api.POST('/v1/playbooks/{id}/runs', {
    params: { path: { id: playbookId }, header: await mutationHeaders(newIdempotencyKey()) },
    body: { object_id: input.object_id, ...(input.due_at ? { due_at: input.due_at } : {}) },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function setPlaybookRunStep(runId: string, index: number, done: boolean): Promise<PlaybookRun> {
  const api = createApi();
  const result = await api.PATCH('/v1/playbook-runs/{id}/steps/{index}', {
    params: { path: { id: runId, index }, header: await sessionHeaders() },
    body: { done },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function cancelPlaybookRun(runId: string): Promise<PlaybookRun> {
  const api = createApi();
  const result = await api.POST('/v1/playbook-runs/{id}/cancel', {
    params: { path: { id: runId }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ------------------------------------------------------------------ helpers

// Turns a playbook title into a valid key: lowercase words joined by dashes.
// The dialog does not ask for a key; the API pattern is enforced here so a
// plain title always produces one.
export function playbookKeyFromTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  if (slug !== '' && PLAYBOOK_KEY_PATTERN.test(slug)) return slug;
  return `playbook-${Date.now().toString(36)}`;
}

export function playbookAppliesToLabel(appliesTo: PlaybookAppliesTo): string {
  switch (appliesTo) {
    case 'contact':
      return 'Contacts';
    case 'company':
      return 'Companies';
    case 'deal':
      return 'Deals';
    case 'campaign':
      return 'Campaigns';
    case null:
      return 'Any record';
  }
}

export function playbookRunStateLabel(state: PlaybookRunState): string {
  switch (state) {
    case 'OPEN':
      return 'Open';
    case 'DONE':
      return 'Done';
    case 'CANCELLED':
      return 'Stopped';
  }
}

export function playbookSourceLabel(source: Playbook['source']): string {
  return source === 'starter' ? 'Starter' : 'Yours';
}
