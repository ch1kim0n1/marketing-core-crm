import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';

import { mockMemberSideEffects } from './handlers-integrations.ts';

// Mock handlers for the M11a workspace surface (contract v13): roles, member
// admin, invitations, workspace delete, AI settings and retention. State is
// per workspace and kept in sessionStorage like the other mock stores, so a
// fresh browser context starts clean.
//
// The mock caller is always the seeded owner (MOCK_CURRENT_PRINCIPAL_ID), so
// owner grants, removals of owners and workspace delete succeed. Email checks
// on invitation accept read the `email` claim of the bearer token the same
// way handlers-auth reads `sub`.

type Schema = components['schemas'];
type Role = Schema['Role'];
type WorkspaceMember = Schema['WorkspaceMember'];
type WorkspaceInvitation = Schema['WorkspaceInvitation'];
type AiSettings = Schema['AiSettings'];

const MEMBERS_KEY = 'bc-mock-workspace-members-v1';
type StoredMember = WorkspaceMember;

const INVITES_KEY = 'bc-mock-workspace-invitations-v1';
type StoredInvitation = WorkspaceInvitation & { token: string; accepted: boolean; revoked: boolean };

const AI_KEY = 'bc-mock-ai-settings-v1';
const DELETED_KEY = 'bc-mock-deleted-workspaces-v1';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING_INVITES = 20;
const EMAIL_MAX = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_PATTERN = /^bci_[A-Za-z0-9_-]{43}$/;

// Same id handlers.ts uses for the always-forbidden workspace. Duplicated as a
// literal because handlers.ts imports this file.
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

const ROLE_IDS = {
  owner: 'c0000000-0000-4000-8000-000000000001',
  admin: 'c0000000-0000-4000-8000-000000000002',
  member: 'c0000000-0000-4000-8000-000000000003',
  viewer: 'c0000000-0000-4000-8000-000000000004',
} as const;

const ADMIN_CAPABILITIES = [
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
  'workspace:admin',
];

const MEMBER_CAPABILITIES = [
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:execute',
  'agent:plan',
];

const STANDARD_ROLES: Role[] = [
  { id: ROLE_IDS.owner, name: 'owner', capabilities: ['*'] },
  { id: ROLE_IDS.admin, name: 'admin', capabilities: [...ADMIN_CAPABILITIES] },
  { id: ROLE_IDS.member, name: 'member', capabilities: [...MEMBER_CAPABILITIES] },
  { id: ROLE_IDS.viewer, name: 'viewer', capabilities: ['object:read'] },
];

function capabilitiesForRole(name: string): string[] {
  if (name === 'owner') return ['*'];
  if (name === 'admin') return ADMIN_CAPABILITIES;
  if (name === 'member') return MEMBER_CAPABILITIES;
  if (name === 'viewer') return ['object:read'];
  return [];
}

// The mock caller is the owner row; the other rows are invited people.
function seedMembers(): StoredMember[] {
  return [
    {
      principal_id: MOCK_CURRENT_PRINCIPAL_ID,
      role: 'owner',
      role_id: ROLE_IDS.owner,
      email: null,
      capabilities: ['*'],
      created_at: '2025-08-14T09:00:00.000Z',
    },
    {
      principal_id: '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a02',
      role: 'admin',
      role_id: ROLE_IDS.admin,
      email: 'casey.example@example.test',
      capabilities: [...ADMIN_CAPABILITIES],
      created_at: '2025-08-20T10:00:00.000Z',
    },
    {
      principal_id: '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a03',
      role: 'member',
      role_id: ROLE_IDS.member,
      email: 'avery.sample@example.test',
      capabilities: [...MEMBER_CAPABILITIES],
      created_at: '2025-09-02T14:30:00.000Z',
    },
    {
      principal_id: '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a04',
      role: 'viewer',
      role_id: ROLE_IDS.viewer,
      email: 'blake.example@example.test',
      capabilities: ['object:read'],
      created_at: '2025-10-05T08:15:00.000Z',
    },
  ];
}

// ------------------------------------------------------------- storage bits

const memoryStores = new Map<string, unknown>();

function loadStore<T>(key: string, fallback: T): T {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return (memoryStores.get(key) as T | undefined) ?? fallback;
}

function saveStore<T>(key: string, value: T): void {
  memoryStores.set(key, value);
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

type MemberStore = Record<string, StoredMember[]>;
type InviteStore = Record<string, StoredInvitation[]>;
type AiStore = Record<string, AiSettings>;
type DeletedStore = Record<string, { deleted_at: string; purge_after: string }>;

function membersOf(workspace: string): StoredMember[] {
  const all = loadStore<MemberStore>(MEMBERS_KEY, {});
  if (all[workspace] === undefined) {
    all[workspace] = seedMembers();
    saveStore(MEMBERS_KEY, all);
  }
  return all[workspace] as StoredMember[];
}

function saveMembers(workspace: string, members: StoredMember[]): void {
  const all = loadStore<MemberStore>(MEMBERS_KEY, {});
  all[workspace] = members;
  saveStore(MEMBERS_KEY, all);
}

function invitesOf(workspace: string): StoredInvitation[] {
  return loadStore<InviteStore>(INVITES_KEY, {})[workspace] ?? [];
}

function saveInvites(workspace: string, invites: StoredInvitation[]): void {
  const all = loadStore<InviteStore>(INVITES_KEY, {});
  all[workspace] = invites;
  saveStore(INVITES_KEY, all);
}

function aiSettingsOf(workspace: string): AiSettings {
  const all = loadStore<AiStore>(AI_KEY, {});
  return all[workspace] ?? { ai_enabled: true, terms_accepted_at: null };
}

function saveAiSettings(workspace: string, settings: AiSettings): void {
  const all = loadStore<AiStore>(AI_KEY, {});
  all[workspace] = settings;
  saveStore(AI_KEY, all);
}

// True when the assistant may answer for this workspace. The assistant mock
// in handlers.ts calls this so PATCH ai-settings is honoured end to end.
export function mockAiEnabled(workspace: string): boolean {
  return aiSettingsOf(workspace).ai_enabled;
}

// The workspace list in handlers-auth filters on this: a deleted workspace is
// unreachable, so it must not be offered for selection.
export function mockWorkspaceDeleted(workspace: string): boolean {
  return isDeleted(workspace);
}

function isDeleted(workspace: string): boolean {
  return loadStore<DeletedStore>(DELETED_KEY, {})[workspace] !== undefined;
}

function markDeleted(workspace: string): void {
  const all = loadStore<DeletedStore>(DELETED_KEY, {});
  const now = new Date();
  all[workspace] = {
    deleted_at: now.toISOString(),
    purge_after: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
  saveStore(DELETED_KEY, all);
}

// ------------------------------------------------------------------ helpers

function requestId(): string {
  return crypto.randomUUID();
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: requestId() } }, status);
}

function errorBody(code: string, message: string, status: number, details?: Array<{ path: string; reason: string }>) {
  return respond(
    { error: { code, message, request_id: requestId(), ...(details ? { details } : {}) } },
    status,
  );
}

// Mirrors FORBIDDEN_WORKSPACE_ID handling in handlers.ts plus the M11a rule
// that a deleted workspace answers like a missing one.
function workspaceGate(request: Request): { workspace: string } | { error: ReturnType<typeof respond> } {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return { error: errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400) };
  }
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return { error: errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403) };
  }
  if (isDeleted(workspace)) {
    return { error: errorBody('NOT_FOUND', 'Workspace not found.', 404) };
  }
  return { workspace };
}

function workspaceName(workspace: string): string {
  // The mock has no workspace directory; the default mock workspace presents
  // as "Workspace" so the typed-name delete flow can be exercised.
  return workspace === 'mock-workspace' ? 'Workspace' : workspace;
}

function roleById(roleId: string): Role | undefined {
  return STANDARD_ROLES.find((role) => role.id === roleId);
}

function memberView(member: StoredMember): WorkspaceMember {
  return { ...member, capabilities: [...member.capabilities] };
}

function invitationView(invite: StoredInvitation): WorkspaceInvitation {
  const expired = invite.status === 'pending' && new Date(invite.expires_at).getTime() <= Date.now();
  return {
    id: invite.id,
    email: invite.email,
    role_id: invite.role_id,
    role: invite.role,
    status: expired ? 'expired' : invite.status,
    created_by: invite.created_by,
    created_at: invite.created_at,
    expires_at: invite.expires_at,
  };
}

// Reads one claim of the bearer token, decoded without verification like the
// subject reader in handlers-auth. The mock never sees a real signature.
function tokenClaim(request: Request, key: 'sub' | 'email'): string | null {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const parts = token.split('.');
  const segment = parts[1];
  if (parts.length !== 3 || segment === undefined) return null;
  try {
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(padded)) as Record<string, unknown>;
    const value = parsed[key];
    return typeof value === 'string' && value !== '' ? value : null;
  } catch {
    return null;
  }
}

function newInviteToken(): string {
  // bci_ plus 43 base64url characters, the shape the contract fixes.
  const bytes = crypto.getRandomValues(new Uint8Array(43));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (const byte of bytes) out += alphabet[byte % 64] ?? '';
  return `bci_${out}`;
}

// Contract limit: 20 accept attempts per minute per identity. The window is
// per mock module instance, which matches one browser session or test file.
const ACCEPT_LIMIT = 20;
const ACCEPT_WINDOW_MS = 60_000;
const acceptAttempts = new Map<string, { count: number; resetAt: number }>();

function acceptRateLimited(request: Request): boolean {
  const identity = tokenClaim(request, 'sub') ?? tokenClaim(request, 'email') ?? 'anonymous';
  const now = Date.now();
  const entry = acceptAttempts.get(identity);
  if (entry === undefined || entry.resetAt <= now) {
    acceptAttempts.set(identity, { count: 1, resetAt: now + ACCEPT_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > ACCEPT_LIMIT;
}

// --------------------------------------------------------------- reset hook

export function resetWorkspaceMocks(): void {
  memoryStores.clear();
  acceptAttempts.clear();
  saveStore(MEMBERS_KEY, {});
  saveStore(INVITES_KEY, {});
  saveStore(AI_KEY, {});
  saveStore(DELETED_KEY, {});
}

// Read-only member list for the agent mocks' management summary. Same rows
// and order the members route returns.
export function mockMembersFor(workspace: string): WorkspaceMember[] {
  return [...membersOf(workspace)]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.principal_id.localeCompare(b.principal_id))
    .map(memberView);
}

// ------------------------------------------------------------------ routes

export const workspaceHandlers: RequestHandler[] = [
  // Roles are the same four standard roles for every workspace.
  http.get(/\/v1\/workspace\/roles$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    return ok(STANDARD_ROLES.map((role) => ({ ...role, capabilities: [...role.capabilities] })));
  }),

  // Members: stateful so PATCH and DELETE are visible to later reads.
  http.get(/\/v1\/workspace\/members$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const sorted = [...membersOf(gate.workspace)].sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.principal_id.localeCompare(b.principal_id),
    );
    return ok(sorted.map(memberView));
  }),
  http.patch(/\/v1\/workspace\/members\/[^/]+$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const workspace = gate.workspace;
    const principalId = new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const roleId = typeof body?.role_id === 'string' ? body.role_id : '';
    const role = roleById(roleId);
    if (!role) {
      return errorBody('NOT_FOUND', 'Role not found.', 404, [{ path: 'role_id', reason: 'unknown' }]);
    }
    const members = membersOf(workspace);
    const index = members.findIndex((member) => member.principal_id === principalId);
    if (index < 0) {
      return errorBody('NOT_FOUND', 'Member not found.', 404);
    }
    const member = members[index] as StoredMember;
    const ownerCount = members.filter((item) => item.role === 'owner').length;
    if (member.role === 'owner' && role.name !== 'owner' && ownerCount <= 1) {
      return errorBody('CONFLICT', 'A workspace needs at least one owner.', 409);
    }
    member.role = role.name;
    member.role_id = role.id;
    member.capabilities = [...role.capabilities];
    saveMembers(workspace, members);
    return ok(memberView(member));
  }),
  http.delete(/\/v1\/workspace\/members\/[^/]+$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const workspace = gate.workspace;
    const principalId = new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
    const members = membersOf(workspace);
    const index = members.findIndex((member) => member.principal_id === principalId);
    if (index < 0) {
      return errorBody('NOT_FOUND', 'Member not found.', 404);
    }
    const member = members[index] as StoredMember;
    const ownerCount = members.filter((item) => item.role === 'owner').length;
    if (member.role === 'owner' && ownerCount <= 1) {
      return errorBody('CONFLICT', 'A workspace needs at least one owner.', 409);
    }
    saveMembers(workspace, members.filter((item) => item.principal_id !== principalId));
    const sideEffects = mockMemberSideEffects(workspace, principalId);
    return ok({
      principal_id: principalId,
      removed: true,
      api_keys_revoked: sideEffects.api_keys_revoked,
      webhooks_deactivated: sideEffects.webhooks_deactivated,
    });
  }),

  // ------------------------------------------------------------- invitations
  http.post(/\/v1\/workspaces\/[^/]+\/invitations$/, async ({ request }) => {
    const workspace = request.headers.get('X-Workspace-ID');
    if (!workspace) {
      return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    }
    if (workspace === FORBIDDEN_WORKSPACE_ID) {
      return errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403);
    }
    if (isDeleted(workspace)) {
      return errorBody('NOT_FOUND', 'Workspace not found.', 404);
    }
    const pathId = new URL(request.url).pathname.split('/').filter(Boolean)[2] ?? '';
    if (pathId !== workspace) {
      return errorBody('NOT_FOUND', 'Workspace not found.', 404);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const roleId = typeof body?.role_id === 'string' ? body.role_id : '';
    if (email === '' || email.length > EMAIL_MAX || !EMAIL_PATTERN.test(email)) {
      return errorBody('VALIDATION_ERROR', 'Enter a valid email address.', 400, [{ path: 'email', reason: 'invalid' }]);
    }
    const role = roleById(roleId);
    if (!role || role.name === 'owner') {
      return errorBody('VALIDATION_ERROR', 'Choose a role for the invitation.', 400, [{ path: 'role_id', reason: 'invalid' }]);
    }
    const invites = invitesOf(workspace);
    const pending = invites.filter((invite) => invite.status === 'pending' && !invite.accepted);
    if (pending.some((invite) => invite.email === email)) {
      return errorBody('CONFLICT', 'This email already has a pending invitation.', 409);
    }
    if (pending.length >= MAX_PENDING_INVITES) {
      return errorBody('CONFLICT', 'This workspace already has 20 pending invitations.', 409);
    }
    const now = new Date();
    const token = newInviteToken();
    const origin = new URL(request.url).origin;
    const invite: StoredInvitation = {
      id: crypto.randomUUID(),
      email,
      role_id: role.id,
      role: role.name,
      status: 'pending',
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
      token,
      accepted: false,
      revoked: false,
    };
    saveInvites(workspace, [...invites, invite]);
    return ok(
      {
        id: invite.id,
        email: invite.email,
        role_id: invite.role_id,
        role: invite.role,
        status: invite.status,
        created_by: invite.created_by,
        created_at: invite.created_at,
        expires_at: invite.expires_at,
        accept_url: `${origin}/invite#token=${token}`,
      },
      201,
    );
  }),
  http.get(/\/v1\/workspace\/invitations$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const visible = invitesOf(gate.workspace)
      .filter((invite) => !invite.accepted && !invite.revoked)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 100)
      .map(invitationView);
    return ok(visible);
  }),
  http.delete(/\/v1\/workspace\/invitations\/[^/]+$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const workspace = gate.workspace;
    const id = new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
    const invites = invitesOf(workspace);
    const invite = invites.find((item) => item.id === id);
    if (!invite) {
      return errorBody('NOT_FOUND', 'Invitation not found.', 404);
    }
    if (invite.accepted) {
      return errorBody('CONFLICT', 'This invitation was already used.', 409);
    }
    // Revoking a revoked invitation succeeds, like the real repository.
    invite.revoked = true;
    saveInvites(workspace, invites);
    return ok({ id, revoked: true });
  }),

  // Invitation accept runs outside a tenant: no X-Workspace-ID is sent.
  http.post(/\/v1\/invitations\/accept$/, async ({ request }) => {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const token = typeof body?.token === 'string' ? body.token : '';
    const invalid = () => errorBody('NOT_FOUND', 'Invitation link is not valid.', 404);
    if (acceptRateLimited(request)) {
      return errorBody('RATE_LIMITED', 'Too many tries. Wait a minute and try again.', 429);
    }
    if (!TOKEN_PATTERN.test(token)) return invalid();
    const inviteStore = loadStore<InviteStore>(INVITES_KEY, {});
    let found: { workspace: string; invite: StoredInvitation; list: StoredInvitation[] } | null = null;
    for (const [workspace, list] of Object.entries(inviteStore)) {
      const invite = list.find((item) => item.token === token);
      if (invite) {
        found = { workspace, invite, list };
        break;
      }
    }
    if (!found || found.invite.accepted || found.invite.revoked || found.invite.status !== 'pending') {
      return invalid();
    }
    if (new Date(found.invite.expires_at).getTime() <= Date.now()) return invalid();
    const email = tokenClaim(request, 'email');
    if (email !== null && email.toLowerCase() !== found.invite.email.toLowerCase()) {
      return errorBody('FORBIDDEN', 'This invitation is for a different email address.', 403);
    }
    const workspace = found.workspace;
    // The joining person is the token subject. Mock-mode API calls carry no
    // token, so they fall back to the seeded mock principal.
    const principalId = tokenClaim(request, 'sub') ?? MOCK_CURRENT_PRINCIPAL_ID;
    const members = membersOf(workspace);
    const existing = members.find((member) => member.principal_id === principalId);
    if (existing) {
      if (existing.role === found.invite.role) {
        found.invite.accepted = true;
        saveInvites(workspace, found.list);
        return ok({ workspace_id: workspace, role: existing.role });
      }
      return errorBody('CONFLICT', 'You are already a member of this workspace with a different role.', 409);
    }
    const role = roleById(found.invite.role_id);
    members.push({
      principal_id: principalId,
      role: found.invite.role,
      role_id: found.invite.role_id,
      email: found.invite.email,
      capabilities: [...(role?.capabilities ?? capabilitiesForRole(found.invite.role))],
      created_at: new Date().toISOString(),
    });
    saveMembers(workspace, members);
    found.invite.accepted = true;
    saveInvites(workspace, found.list);
    return ok({ workspace_id: workspace, role: found.invite.role }, 201);
  }),

  // ------------------------------------------------------------- AI settings
  http.get(/\/v1\/workspace\/ai-settings$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    return ok(aiSettingsOf(gate.workspace));
  }),
  http.patch(/\/v1\/workspace\/ai-settings$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body.ai_enabled !== 'boolean') {
      return errorBody('VALIDATION_ERROR', 'Send ai_enabled as true or false.', 400, [{ path: 'ai_enabled', reason: 'invalid' }]);
    }
    const settings = aiSettingsOf(gate.workspace);
    settings.ai_enabled = body.ai_enabled;
    saveAiSettings(gate.workspace, settings);
    return ok(settings);
  }),

  // --------------------------------------------------------------- retention
  http.get(/\/v1\/workspace\/retention$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    return ok({
      upload_days: 30,
      audit_days: 365,
      purge_days: 30,
      uploads_pending_removal: 2,
      oldest_upload_at: '2026-01-10T12:00:00.000Z',
    });
  }),

  // -------------------------------------------------------- workspace delete
  http.post(/\/v1\/workspaces\/[^/]+\/delete$/, async ({ request }) => {
    const workspace = request.headers.get('X-Workspace-ID');
    if (!workspace) {
      return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    }
    if (workspace === FORBIDDEN_WORKSPACE_ID) {
      return errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403);
    }
    const pathId = new URL(request.url).pathname.split('/').filter(Boolean)[2] ?? '';
    if (pathId !== workspace || isDeleted(workspace)) {
      return errorBody('NOT_FOUND', 'Workspace not found.', 404);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const confirmName = typeof body?.confirm_name === 'string' ? body.confirm_name : '';
    if (confirmName !== workspaceName(workspace)) {
      return errorBody('VALIDATION_ERROR', 'Type the workspace name exactly to confirm deletion.', 400, [
        { path: 'confirm_name', reason: 'mismatch' },
      ]);
    }
    const deleted = loadStore<DeletedStore>(DELETED_KEY, {})[workspace];
    if (deleted === undefined) {
      markDeleted(workspace);
    }
    const record = loadStore<DeletedStore>(DELETED_KEY, {})[workspace] as { deleted_at: string; purge_after: string };
    return ok({ id: workspace, deleted_at: record.deleted_at, purge_after: record.purge_after });
  }),
];
