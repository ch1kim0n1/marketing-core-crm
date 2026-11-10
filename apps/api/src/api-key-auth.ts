import { createHash, timingSafeEqual } from 'node:crypto';

import { DomainError, type Capability, type TenantContext } from '@bc/contracts';

import type { ApiDeps } from './routes.ts';

// Customer API key auth (contract v12 section 5). Tokens look like
// bck_<key_id 16 hex>_<secret 43 base64url chars>. Only the sha256 of the
// secret is stored, checked in constant time. Keys live in
// auth_private.api_key_directory and are found through ApiKeyDirectory.

export const API_KEY_TOKEN_PATTERN = /^bck_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/;

export const API_KEY_RATE_LIMIT = 120;
export const API_KEY_RATE_WINDOW_MS = 60_000;
export const API_KEY_TOUCH_INTERVAL_MS = 60_000;

export interface ParsedApiKeyToken {
  readonly keyId: string;
  readonly secret: string;
}

// Returns null for anything that does not match the token shape; malformed
// tokens are rejected before any directory lookup.
export function parseApiKeyToken(token: string): ParsedApiKeyToken | null {
  const match = API_KEY_TOKEN_PATTERN.exec(token);
  if (match === null) return null;
  const keyId = match[1];
  const secret = match[2];
  if (keyId === undefined || secret === undefined) return null;
  return { keyId, secret };
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function hexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export interface FixedWindowLimiter {
  /** Counts one hit for key; false when the key is over the limit this window. */
  allow(key: string): boolean;
}

// Fixed-window counter per key, reset each window. Used for the 120 per
// minute API key limit; small and predictable for tests.
export function createFixedWindowLimiter(options: {
  readonly limit: number;
  readonly windowMs: number;
  readonly now?: () => number;
}): FixedWindowLimiter {
  const now = options.now ?? (() => Date.now());
  const hits = new Map<string, { window: number; count: number }>();
  return {
    allow(key: string): boolean {
      const window = Math.floor(now() / options.windowMs);
      const entry = hits.get(key);
      const count = entry !== undefined && entry.window === window ? entry.count + 1 : 1;
      hits.set(key, { window, count });
      return count <= options.limit;
    },
  };
}

// last_used_at is written at most once per minute per key (contract v12).
export function createTouchTracker(options?: { readonly intervalMs?: number; readonly now?: () => number }) {
  const intervalMs = options?.intervalMs ?? API_KEY_TOUCH_INTERVAL_MS;
  const now = options?.now ?? (() => Date.now());
  const lastTouch = new Map<string, number>();
  return {
    due(keyId: string): boolean {
      const previous = lastTouch.get(keyId);
      const timestamp = now();
      if (previous !== undefined && timestamp - previous < intervalMs) return false;
      lastTouch.set(keyId, timestamp);
      return true;
    },
  };
}

export interface ApiKeyAuthState {
  readonly limiter: FixedWindowLimiter;
  readonly touch: ReturnType<typeof createTouchTracker>;
}

export function createApiKeyAuthState(): ApiKeyAuthState {
  return {
    limiter: createFixedWindowLimiter({
      limit: API_KEY_RATE_LIMIT,
      windowMs: API_KEY_RATE_WINDOW_MS,
    }),
    touch: createTouchTracker(),
  };
}

// Capability fallback for stores whose transactions do not load grants (the
// in-memory fake). Production UnitOfWork replaces it with the key creator's
// real grants inside withTenant; requireCapability still applies the keyScope
// rules on top, so workspace:admin stays refused either way.
const API_KEY_FALLBACK_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'schema:write',
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:approve',
  'import:execute',
  'audit:read',
  'agent:plan',
  'agent:execute',
]);

function invalidApiKey(): never {
  throw new DomainError('UNAUTHENTICATED', 'Invalid API key');
}

// Verifies a bck_ bearer token end to end and returns the tenant context for
// the request. Throws DomainError UNAUTHENTICATED (401), FORBIDDEN (403) or
// RATE_LIMITED (429). Never logs or returns the secret.
export async function verifyApiKeyToken(
  deps: ApiDeps,
  state: ApiKeyAuthState,
  token: string,
  workspaceHeader: string | undefined,
  requestId: string,
  onTouchError?: (error: unknown) => void,
): Promise<TenantContext> {
  const parsed = parseApiKeyToken(token);
  const directory = deps.apiKeyDirectory;
  if (parsed === null || directory === undefined) invalidApiKey();

  const found = await directory.find(parsed.keyId);
  if (found === null || found.revoked_at !== null) invalidApiKey();

  const presented = sha256Hex(parsed.secret);
  if (!hexEqual(presented, found.secret_sha256)) invalidApiKey();

  if (workspaceHeader !== undefined && workspaceHeader !== found.tenant_id) {
    throw new DomainError('FORBIDDEN', 'API key belongs to a different workspace');
  }

  if (!state.limiter.allow(parsed.keyId)) {
    throw new DomainError('RATE_LIMITED', 'Too many requests for this API key');
  }

  const ctx: TenantContext = {
    tenantId: found.tenant_id,
    principalId: found.principal_id,
    requestId,
    capabilities: API_KEY_FALLBACK_CAPABILITIES,
    keyScope: found.scope,
  };

  const apiKeys = deps.apiKeys;
  if (apiKeys !== undefined && state.touch.due(parsed.keyId)) {
    try {
      await deps.uow.withTenant(ctx, (tx) => apiKeys.touch(tx, parsed.keyId));
    } catch (error) {
      onTouchError?.(error);
    }
  }

  return ctx;
}
