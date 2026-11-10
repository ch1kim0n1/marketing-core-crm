import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

type Preferences = components['schemas']['Preferences'];

// Mock handlers owned by the webA lane (M9 tour and preferences). Add handlers
// here, not in handlers.ts. State lives in sessionStorage so it survives a
// page reload in the same tab, like the other mock stores.
const PREFS_KEY = 'bc-mock-preferences-v1';
const VALID_THEMES = new Set(['light', 'dark']);
const VALID_TEXT_SIZES = new Set(['normal', 'large', 'xlarge']);
const PATCH_FIELDS = new Set(['tour_seen', 'theme', 'text_size']);

let memoryPrefs: Preferences | null = null;

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function defaultPrefs(): Preferences {
  return { tour_seen_at: null, theme: null, text_size: null };
}

function loadPrefs(): Preferences {
  if (isBrowser()) {
    try {
      const raw = sessionStorage.getItem(PREFS_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Partial<Preferences>;
        return {
          tour_seen_at: typeof parsed.tour_seen_at === 'string' ? parsed.tour_seen_at : null,
          theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : null,
          text_size:
            parsed.text_size === 'normal' ||
            parsed.text_size === 'large' ||
            parsed.text_size === 'xlarge'
              ? parsed.text_size
              : null,
        };
      }
    } catch {
      // Corrupt value: fall through to the defaults.
    }
  }
  return memoryPrefs ?? defaultPrefs();
}

function savePrefs(prefs: Preferences): void {
  if (isBrowser()) {
    try {
      sessionStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
      return;
    } catch {
      // Storage blocked; keep the in-memory copy for this session.
    }
  }
  memoryPrefs = prefs;
}

// Called by unit tests next to resetMockState. Playwright gets a fresh
// sessionStorage per browser context, so no setup hook is needed there.
export function resetTourMock(): void {
  memoryPrefs = null;
  if (isBrowser()) {
    try {
      sessionStorage.removeItem(PREFS_KEY);
    } catch {
      // ignore
    }
  }
}

function requestId(): string {
  return crypto.randomUUID();
}

function meta(): { request_id: string } {
  return { request_id: requestId() };
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function ok(data: unknown) {
  return respond({ data, meta: meta() });
}

function requireWorkspace(request: Request): ReturnType<typeof respond> | null {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
  }
  if (workspace === '00000000-0000-4000-8000-0000000000ff') {
    return errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403);
  }
  return null;
}

export const tourHandlers: RequestHandler[] = [
  http.get(/\/v1\/me\/preferences$/, ({ request }) => {
    const denied = requireWorkspace(request);
    if (denied) return denied;
    return ok(loadPrefs());
  }),
  http.patch(/\/v1\/me\/preferences$/, async ({ request }) => {
    const denied = requireWorkspace(request);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return errorBody('VALIDATION_ERROR', 'Request body must be JSON.', 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return errorBody('VALIDATION_ERROR', 'Request body must be an object.', 400);
    }

    const patch = body as Record<string, unknown>;
    for (const key of Object.keys(patch)) {
      if (!PATCH_FIELDS.has(key)) {
        return errorBody('VALIDATION_ERROR', `Unknown field "${key}" in preferences update.`, 400);
      }
    }
    if ('tour_seen' in patch && typeof patch.tour_seen !== 'boolean') {
      return errorBody('VALIDATION_ERROR', 'tour_seen must be true or false.', 400);
    }
    if ('theme' in patch && patch.theme !== null && !VALID_THEMES.has(patch.theme as string)) {
      return errorBody('VALIDATION_ERROR', 'theme must be light, dark or null.', 400);
    }
    if (
      'text_size' in patch &&
      patch.text_size !== null &&
      !VALID_TEXT_SIZES.has(patch.text_size as string)
    ) {
      return errorBody('VALIDATION_ERROR', 'text_size must be normal, large, xlarge or null.', 400);
    }

    const prefs = loadPrefs();
    if ('tour_seen' in patch) {
      // The first "seen" stamps the time once; false clears it.
      prefs.tour_seen_at = patch.tour_seen === true ? (prefs.tour_seen_at ?? new Date().toISOString()) : null;
    }
    if ('theme' in patch) {
      prefs.theme = patch.theme as Preferences['theme'];
    }
    if ('text_size' in patch) {
      prefs.text_size = patch.text_size as Preferences['text_size'];
    }
    savePrefs(prefs);
    return ok(prefs);
  }),
];
