import { apiBaseUrl } from '../api.ts';
import { getAccessToken } from './session.ts';
import { WORKSPACE_CHOICE_KEY } from './config.ts';

// Workspace selection for auth mode 'oidc'. GET /v1/workspaces needs only the
// bearer token; every other endpoint also needs X-Workspace-ID. The chosen id
// is kept in localStorage so it survives reloads. A person can belong to at
// most three workspaces.

export type WorkspaceInfo = {
  id: string;
  name: string;
  created_at: string;
};

export const WORKSPACE_LIMIT = 3;

// Dispatched on window when the workspace choice changes so the account menu
// can refresh the displayed name without a reload.
export const WORKSPACE_CHANGED_EVENT = 'bc:workspace-changed';

// Dispatched by the account menu. Switch clears the stored choice and asks
// AuthGate for a new one; create jumps straight to the create step.
export const WORKSPACE_SWITCH_EVENT = 'bc:workspace-switch';
export const WORKSPACE_CREATE_EVENT = 'bc:workspace-create';

export class WorkspaceRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkspaceRequestError';
    this.status = status;
  }
}

function safeLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getSelectedWorkspaceId(): string | null {
  const storage = safeLocalStorage();
  if (storage === null) return null;
  try {
    const id = storage.getItem(WORKSPACE_CHOICE_KEY);
    return id === null || id === '' ? null : id;
  } catch {
    return null;
  }
}

function notifyWorkspaceChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(WORKSPACE_CHANGED_EVENT));
}

export function selectWorkspace(id: string): void {
  const storage = safeLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(WORKSPACE_CHOICE_KEY, id);
    } catch {
      // Storage blocked; the choice lives only for this page load.
    }
  }
  notifyWorkspaceChanged();
}

// Removes the stored choice. The caller decides what to show next (the
// switch flow re-runs workspace resolution in AuthGate).
export function clearWorkspaceSelection(): void {
  const storage = safeLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(WORKSPACE_CHOICE_KEY);
    } catch {
      // Ignore.
    }
  }
  notifyWorkspaceChanged();
}

function errorMessageFrom(body: unknown, fallback: string): string {
  if (body !== null && typeof body === 'object') {
    const error = (body as { error?: unknown }).error;
    if (error !== null && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message !== '') return message;
    }
  }
  return fallback;
}

let workspacesPromise: Promise<WorkspaceInfo[]> | null = null;

export function invalidateWorkspaces(): void {
  workspacesPromise = null;
}

// Workspaces the signed-in person belongs to. Cached for the page load;
// selectWorkspace and createWorkspace keep the cache honest.
export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
  workspacesPromise ??= (async () => {
    const token = getAccessToken();
    const response = await fetch(`${apiBaseUrl()}/v1/workspaces`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    });
    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      throw new WorkspaceRequestError(
        errorMessageFrom(body, 'Could not load your workspaces.'),
        response.status,
      );
    }
    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw new WorkspaceRequestError('Could not load your workspaces.', response.status);
    }
    return data
      .filter(
        (item): item is WorkspaceInfo =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as WorkspaceInfo).id === 'string' &&
          typeof (item as WorkspaceInfo).name === 'string',
      )
      .map((item) => ({
        id: item.id,
        name: item.name,
        created_at: typeof item.created_at === 'string' ? item.created_at : '',
      }));
  })();
  try {
    return await workspacesPromise;
  } catch (error) {
    workspacesPromise = null;
    throw error;
  }
}

export async function createWorkspace(name: string): Promise<WorkspaceInfo> {
  const token = getAccessToken();
  const response = await fetch(`${apiBaseUrl()}/v1/workspaces`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ name }),
  });
  const body = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    throw new WorkspaceRequestError(
      errorMessageFrom(body, 'Could not create the workspace.'),
      response.status,
    );
  }
  const data = (body as { data?: unknown }).data;
  if (data === null || typeof data !== 'object' || typeof (data as WorkspaceInfo).id !== 'string') {
    throw new WorkspaceRequestError('Could not create the workspace.', response.status);
  }
  const workspace = data as WorkspaceInfo;
  invalidateWorkspaces();
  return workspace;
}

export type WorkspaceStepDecision =
  | { kind: 'ready'; workspaceId: string }
  | { kind: 'create' }
  | { kind: 'pick' };

// What to show after sign-in: an existing valid choice wins, a single
// workspace is selected silently, zero means create, more than one means pick.
export function decideWorkspaceStep(
  workspaces: WorkspaceInfo[],
  selectedId: string | null,
): WorkspaceStepDecision {
  if (selectedId !== null && workspaces.some((workspace) => workspace.id === selectedId)) {
    return { kind: 'ready', workspaceId: selectedId };
  }
  if (workspaces.length === 0) return { kind: 'create' };
  if (workspaces.length === 1) return { kind: 'ready', workspaceId: workspaces[0]!.id };
  return { kind: 'pick' };
}

// Name to show in the account menu. Falls back to a plain label while the
// list is still loading or the choice is not in it.
export async function getWorkspaceDisplayName(): Promise<string> {
  const selectedId = getSelectedWorkspaceId();
  try {
    const workspaces = await listWorkspaces();
    const match = workspaces.find((workspace) => workspace.id === selectedId);
    return match?.name ?? 'Workspace';
  } catch {
    return 'Workspace';
  }
}
