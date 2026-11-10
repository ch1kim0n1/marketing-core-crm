// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKSPACE_CHOICE_KEY } from '../src/lib/auth/config.ts';
import { clearAuthSession, saveAuthSession } from '../src/lib/auth/session.ts';
import {
  clearWorkspaceSelection,
  createWorkspace,
  decideWorkspaceStep,
  getSelectedWorkspaceId,
  listWorkspaces,
  selectWorkspace,
  invalidateWorkspaces,
  WorkspaceRequestError,
} from '../src/lib/auth/workspace.ts';
import type { WorkspaceInfo } from '../src/lib/auth/workspace.ts';

const ws = (id: string, name = id): WorkspaceInfo => ({ id, name, created_at: '2026-01-01T00:00:00Z' });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearAuthSession();
  invalidateWorkspaces();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('decideWorkspaceStep', () => {
  it('keeps a valid stored choice', () => {
    expect(decideWorkspaceStep([ws('a'), ws('b'), ws('c')], 'b')).toEqual({
      kind: 'ready',
      workspaceId: 'b',
    });
  });

  it('creates when there are no workspaces', () => {
    expect(decideWorkspaceStep([], null)).toEqual({ kind: 'create' });
  });

  it('selects silently when there is exactly one', () => {
    expect(decideWorkspaceStep([ws('only')], null)).toEqual({ kind: 'ready', workspaceId: 'only' });
    // A stale stored id does not block the single workspace.
    expect(decideWorkspaceStep([ws('only')], 'gone')).toEqual({ kind: 'ready', workspaceId: 'only' });
  });

  it('asks for a pick with two or more and no valid choice', () => {
    expect(decideWorkspaceStep([ws('a'), ws('b')], null)).toEqual({ kind: 'pick' });
    expect(decideWorkspaceStep([ws('a'), ws('b'), ws('c')], 'gone')).toEqual({ kind: 'pick' });
  });
});

describe('workspace choice storage', () => {
  it('stores, reads and clears the choice in localStorage', () => {
    expect(getSelectedWorkspaceId()).toBeNull();
    selectWorkspace('ws-9');
    expect(getSelectedWorkspaceId()).toBe('ws-9');
    expect(window.localStorage.getItem(WORKSPACE_CHOICE_KEY)).toBe('ws-9');
    clearWorkspaceSelection();
    expect(getSelectedWorkspaceId()).toBeNull();
  });
});

describe('listWorkspaces and createWorkspace', () => {
  it('lists workspaces with the bearer token and no workspace header', async () => {
    saveAuthSession('tok', Date.now() + 60_000);
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () =>
        jsonResponse({ data: [ws('a', 'Alpha'), ws('b', 'Beta')], meta: { request_id: 'r' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const list = await listWorkspaces();
    expect(list.map((item) => item.name)).toEqual(['Alpha', 'Beta']);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/workspaces');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect((init.headers as Record<string, string>)['X-Workspace-ID']).toBeUndefined();
  });

  it('creates a workspace and returns the 201 body', async () => {
    saveAuthSession('tok', Date.now() + 60_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ data: ws('new-id', 'New Space'), meta: { request_id: 'r' } }, 201),
      ),
    );
    const created = await createWorkspace('New Space');
    expect(created.id).toBe('new-id');
    expect(created.name).toBe('New Space');
  });

  it('surfaces the API plain message on the 3 workspace limit', async () => {
    saveAuthSession('tok', Date.now() + 60_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { code: 'FORBIDDEN', message: 'You can belong to at most 3 workspaces.', request_id: 'r' } },
          403,
        ),
      ),
    );
    const failure = await createWorkspace('Fourth').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkspaceRequestError);
    expect((failure as WorkspaceRequestError).status).toBe(403);
    expect((failure as Error).message).toBe('You can belong to at most 3 workspaces.');
  });

  it('rejects invalid names client side is left to the server; the client sends what it is given', async () => {
    saveAuthSession('tok', Date.now() + 60_000);
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        { error: { code: 'VALIDATION_ERROR', message: 'Workspace name must be between 1 and 80 characters.', request_id: 'r' } },
        400,
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(createWorkspace('x'.repeat(81))).rejects.toThrow('between 1 and 80');
  });
});
