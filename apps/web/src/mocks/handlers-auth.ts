import { http, HttpResponse, type RequestHandler } from 'msw';

import { mockWorkspaceDeleted } from './handlers-workspace.ts';

// Mock handlers owned by the web-auth lane (M8): workspaces list and create.
// Same semantics as the API contract: GET needs only the bearer token (the
// mock accepts any or none), POST validates the name and enforces the
// three-workspace limit per person. State is per session in sessionStorage,
// keyed by the token subject so different fake people get separate lists.

export type MockWorkspace = {
  id: string;
  name: string;
  created_at: string;
};

const WORKSPACES_KEY = 'bc-mock-workspaces-v1';
const WORKSPACE_LIMIT = 3;
const NAME_MAX = 80;

// In-memory fallback for the node test server, where sessionStorage does not
// exist. Browser sessions always use sessionStorage.
let memoryStore: Record<string, MockWorkspace[]> = {};

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function loadStore(): Record<string, MockWorkspace[]> {
  if (!isBrowser()) return memoryStore;
  try {
    const raw = sessionStorage.getItem(WORKSPACES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, MockWorkspace[]>;
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveStore(store: Record<string, MockWorkspace[]>): void {
  if (!isBrowser()) {
    memoryStore = store;
    return;
  }
  try {
    sessionStorage.setItem(WORKSPACES_KEY, JSON.stringify(store));
  } catch {
    // Storage blocked; the in-memory copy still serves this session.
  }
}

// Test hook: clears stored mock workspaces between unit tests.
export function resetAuthMockState(): void {
  memoryStore = {};
  if (isBrowser()) {
    try {
      sessionStorage.removeItem(WORKSPACES_KEY);
    } catch {
      // Ignore.
    }
  }
}

function base64UrlToText(value: string): string | null {
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

// The mock does not verify signatures; it only reads sub for per-person state.
function subjectFor(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payloadPart = token.split('.')[1];
  if (!payloadPart) return 'anonymous';
  const text = base64UrlToText(payloadPart);
  if (text === null) return 'anonymous';
  try {
    const payload = JSON.parse(text) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : 'anonymous';
  } catch {
    return 'anonymous';
  }
}

function workspacesFor(subject: string): MockWorkspace[] {
  const store = loadStore();
  return store[subject] ?? [];
}

function requestId(): string {
  return crypto.randomUUID();
}

function errorBody(code: string, message: string, status: number) {
  const id = requestId();
  return HttpResponse.json(
    { error: { code, message, request_id: id } },
    { status, headers: { 'X-Request-ID': id } },
  );
}

function ok(data: unknown, status = 200) {
  const id = requestId();
  return HttpResponse.json(
    { data, meta: { request_id: id } },
    { status, headers: { 'X-Request-ID': id } },
  );
}

export const authHandlers: RequestHandler[] = [
  http.get(/\/v1\/workspaces$/, ({ request }) => {
    // M11a: a deleted workspace is unreachable, so it is never listed.
    return ok(workspacesFor(subjectFor(request)).filter((item) => !mockWorkspaceDeleted(item.id)));
  }),

  http.post(/\/v1\/workspaces$/, async ({ request }) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorBody('VALIDATION_ERROR', 'The request body must be JSON.', 400);
    }
    const name = (body as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || name.trim() === '' || name.trim().length > NAME_MAX) {
      return errorBody(
        'VALIDATION_ERROR',
        'Workspace name must be between 1 and 80 characters.',
        400,
      );
    }
    const subject = subjectFor(request);
    const store = loadStore();
    const list = store[subject] ?? [];
    if (list.length >= WORKSPACE_LIMIT) {
      return errorBody(
        'FORBIDDEN',
        'You can belong to at most 3 workspaces.',
        403,
      );
    }
    const workspace: MockWorkspace = {
      id: crypto.randomUUID(),
      name: name.trim(),
      created_at: new Date().toISOString(),
    };
    store[subject] = [...list, workspace];
    saveStore(store);
    return ok(workspace, 201);
  }),
];
