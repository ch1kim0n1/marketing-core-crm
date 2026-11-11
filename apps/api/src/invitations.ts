import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { identityKey } from '@bc/domain';
import { DomainError } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { createFixedWindowLimiter } from './api-key-auth.ts';
import {
  requireCapability,
  requireIdempotencyKey,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
import type {
  ApiInvitation,
  ApiInvitationAccepted,
  ApiInvitationRevoked,
  ApiWorkspaceInvitation,
} from './types.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// M11a invitations (contract v13 section 3). Links are copied by hand; no
// email is sent. The token is 'bci_' plus 43 base64url characters; only its
// sha256 is stored and the token itself is never logged. Creation answers
// with the token inside accept_url, so the response is never written to the
// idempotency table even though the route requires an Idempotency-Key.
// Acceptance runs outside a tenant unit of work like POST /v1/workspaces.

const INVITATION_TOKEN_PATTERN = /^bci_[A-Za-z0-9_-]{43}$/;
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_MAX = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCEPT_RATE_LIMIT = 20;
const ACCEPT_RATE_WINDOW_MS = 60_000;
const DEFAULT_WEB_PUBLIC_URL = 'http://localhost:3000';

export interface InvitationCreateInput {
  readonly email: string;
  readonly role_id: string;
}

// Email is trimmed and lower-cased before the shape check; the normalized
// value is what the repository stores and compares.
export function parseInvitationCreate(body: unknown): InvitationCreateInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'email' && key !== 'role_id') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const rawEmail = body.email;
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (
    typeof rawEmail !== 'string' ||
    email.length < 1 ||
    email.length > EMAIL_MAX ||
    !EMAIL_PATTERN.test(email)
  ) {
    errors.push({ path: 'email', reason: rawEmail === undefined ? 'required' : 'invalid' });
  }
  const roleId = body.role_id;
  if (typeof roleId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roleId)) {
    errors.push({ path: 'role_id', reason: roleId === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { email, role_id: roleId as string };
}

function parseInvitationAcceptBody(body: unknown): { token: string } {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'token') errors.push({ path: key, reason: 'unexpected_field' });
  }
  if (typeof body.token !== 'string' || body.token.length < 1) {
    errors.push({ path: 'token', reason: body.token === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { token: body.token as string };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function invalidInvitationLink(): never {
  throw new DomainError('NOT_FOUND', 'Invitation link is not valid.');
}

function webPublicUrl(deps: ApiDeps): string {
  const raw = deps.webPublicUrl ?? DEFAULT_WEB_PUBLIC_URL;
  return raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

function unavailable(what: string): never {
  throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', `${what} are unavailable`);
}

// Tenant-scoped invitation management: create under the workspace id in the
// path (which must equal X-Workspace-ID), list and revoke under
// /v1/workspace/invitations.
export function registerInvitationRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.invitations;

  app.post('/workspaces/:id/invitations', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (id !== ctx.tenantId) {
      throw new DomainError('NOT_FOUND', 'Workspace not found');
    }
    // The OpenAPI contract requires the header; the response carries the
    // token so it is validated but never looked up or stored.
    requireIdempotencyKey(request);
    const input = parseInvitationCreate(request.body);
    if (store === undefined) unavailable('Invitations');
    const token = `bci_${randomBytes(32).toString('base64url')}`;
    const tokenSha256 = sha256Hex(token);
    const now = deps.now?.() ?? new Date();
    const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
    const created = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'invitation');
      return store.create(tx, {
        email_normalized: input.email,
        role_id: input.role_id,
        token_sha256: tokenSha256,
        expires_at: expiresAt.toISOString(),
      });
    });
    const data: ApiInvitation = {
      id: created.id,
      expires_at: created.expires_at,
      role_id: input.role_id,
      accept_url: `${webPublicUrl(deps)}/invite#token=${token}`,
    };
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.get('/workspace/invitations', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) unavailable('Invitations');
    const records = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'invitation');
      return store.list(tx);
    });
    const data: ApiWorkspaceInvitation[] = records.map((record) => ({
      id: record.id,
      email: record.email,
      role_id: record.role_id,
      role: record.role,
      status: record.status,
      created_by: record.created_by,
      created_at: record.created_at,
      expires_at: record.expires_at,
    }));
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.delete('/workspace/invitations/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (store === undefined) unavailable('Invitations');
    await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'invitation');
      return store.revoke(tx, id);
    });
    const data: ApiInvitationRevoked = { id, revoked: true };
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}

// POST /v1/invitations/accept. Registered outside the tenant-scoped plugin:
// the caller proves who they are with the bearer token only and has no
// workspace membership yet. Every token failure answers the same 404 so
// tokens cannot be probed. The token is never logged.
export function registerInvitationAcceptRoute(app: FastifyInstance, deps: ApiDeps): void {
  const limiter = createFixedWindowLimiter({
    limit: ACCEPT_RATE_LIMIT,
    windowMs: ACCEPT_RATE_WINDOW_MS,
  });

  const identityOf = async (request: FastifyRequest): Promise<{ key: string; email: string | null }> => {
    const header = request.headers.authorization;
    const raw = Array.isArray(header) ? header[0] : header;
    const token = typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice('Bearer '.length) : '';
    if (token.length === 0) throw new DomainError('UNAUTHENTICATED', 'Missing bearer token');
    try {
      const identity = await deps.verifier.verify(token);
      return {
        key: identityKey(identity.issuer, identity.subject),
        email: typeof identity.email === 'string' ? identity.email : null,
      };
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Invalid bearer token');
    }
  };

  app.post('/invitations/accept', async (request, reply) => {
    const identity = await identityOf(request);
    if (!limiter.allow(identity.key)) {
      throw new DomainError('RATE_LIMITED', 'Too many invitation attempts');
    }
    const input = parseInvitationAcceptBody(request.body);
    if (!INVITATION_TOKEN_PATTERN.test(input.token)) {
      invalidInvitationLink();
    }
    const directory = deps.invitationDirectory;
    const acceptor = deps.invitationAcceptor;
    if (directory === undefined || acceptor === undefined) {
      unavailable('Invitations');
    }
    const tokenSha256 = sha256Hex(input.token);
    const found = await directory.find(tokenSha256);
    if (found === null) {
      invalidInvitationLink();
    }
    try {
      const accepted = await acceptor.accept({
        tenant_id: found.tenant_id,
        token_sha256: tokenSha256,
        subject: identity.key,
        email: identity.email,
      });
      const data: ApiInvitationAccepted = {
        workspace_id: accepted.workspace_id,
        role: accepted.role,
      };
      return reply.send(successEnvelope(data, request.bcRequestId));
    } catch (error) {
      if (error instanceof DomainError && error.code === 'NOT_FOUND') {
        invalidInvitationLink();
      }
      throw error;
    }
  });
}
