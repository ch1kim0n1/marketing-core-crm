import type { FastifyInstance } from 'fastify';

import type { TenantTx } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { requireCapability, tenantContext, type ApiDeps } from './routes.ts';
import { isUuid } from './tenancy.ts';
import {
  toApiWorkspaceMember,
  type ApiMemberRemoved,
  type ApiRole,
  type ApiWorkspaceMember,
} from './types.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// M11a member administration (contract v13 sections 1 and 2):
// GET /v1/workspace/roles, PATCH and DELETE /v1/workspace/members/{principal_id}.
// workspace:admin covers all three; granting or changing the owner role, and
// removing an owner, additionally need workspace:owner. The last owner can
// never be demoted or removed (the repository answers CONFLICT). No
// Idempotency-Key on these routes.

export interface MemberRolePatchInput {
  readonly role_id: string;
}

export function parseMemberRolePatch(body: unknown): MemberRolePatchInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'role_id') errors.push({ path: key, reason: 'unexpected_field' });
  }
  if (!isUuid(body.role_id)) {
    errors.push({ path: 'role_id', reason: body.role_id === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { role_id: body.role_id as string };
}

function unavailable(stores: string): never {
  throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', `${stores} are unavailable`);
}

// The current role of the target member decides whether workspace:owner is
// needed on top of workspace:admin. AccessReader supplies the member list;
// without it the owner checks cannot run, so the route is unavailable.
async function currentMemberRole(
  deps: ApiDeps,
  tx: TenantTx,
  principalId: string,
): Promise<{ role: string; role_id: string } | null> {
  const access = deps.access;
  if (access === undefined) unavailable('Workspace directory');
  const members = await access.listMembers(tx);
  const found = members.find((member) => member.principal_id === principalId);
  return found === undefined ? null : { role: found.role, role_id: found.role_id };
}

export function registerMemberRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const members = deps.members;

  app.get('/workspace/roles', async (request, reply) => {
    const ctx = tenantContext(request);
    if (members === undefined) unavailable('Workspace roles');
    const roles = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_role');
      return members.listRoles(tx);
    });
    const data: ApiRole[] = roles.map((role) => ({
      id: role.id,
      name: role.name,
      capabilities: [...role.capabilities],
    }));
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.patch('/workspace/members/:principal_id', async (request, reply) => {
    const ctx = tenantContext(request);
    const principalId = uuidParam(request.params, 'principal_id');
    const input = parseMemberRolePatch(request.body);
    if (members === undefined) unavailable('Workspace members');
    const updated = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_member');
      const roles = await members.listRoles(tx);
      const target = roles.find((role) => role.id === input.role_id);
      const current = await currentMemberRole(deps, tx, principalId);
      const ownerRole = roles.find((role) => role.name === 'owner');
      const touchesOwner =
        target?.name === 'owner' ||
        current?.role === 'owner' ||
        (ownerRole !== undefined && current?.role_id === ownerRole.id);
      if (touchesOwner) {
        requireCapability(deps, tx, ctx, 'workspace:owner', 'workspace_member');
      }
      return members.setRole(tx, principalId, input.role_id);
    });
    const data: ApiWorkspaceMember = toApiWorkspaceMember(updated);
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.delete('/workspace/members/:principal_id', async (request, reply) => {
    const ctx = tenantContext(request);
    const principalId = uuidParam(request.params, 'principal_id');
    if (members === undefined) unavailable('Workspace members');
    const removed = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_member');
      const current = await currentMemberRole(deps, tx, principalId);
      if (current?.role === 'owner') {
        requireCapability(deps, tx, ctx, 'workspace:owner', 'workspace_member');
      }
      return members.remove(tx, principalId);
    });
    const data: ApiMemberRemoved = {
      principal_id: principalId,
      removed: true,
      api_keys_revoked: removed.api_keys_revoked,
      webhooks_deactivated: removed.webhooks_deactivated,
    };
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}
