import type { FastifyInstance } from 'fastify';

import { ApiHttpError, successEnvelope } from './envelope.ts';
import { runRead, tenantContext, type ApiDeps } from './routes.ts';
import type { ApiWorkspaceMember } from './types.ts';

// GET /v1/workspace/members (assistant-export-members contract, v9). Reads
// the tenant directory through AccessReader under audit:read. Members carry
// principal_id, role, capabilities and created_at only; subject and
// identity_key are never part of this port's shape.

export function registerWorkspaceRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get('/workspace/members', async (request, reply) => {
    const ctx = tenantContext(request);
    const access = deps.access;
    if (access === undefined) {
      throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Workspace directory is unavailable');
    }
    const members = await runRead(deps, ctx, 'audit:read', 'workspace', (tx) =>
      access.listMembers(tx),
    );
    const sorted = [...members].sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.principal_id.localeCompare(b.principal_id),
    );
    const data: ApiWorkspaceMember[] = sorted.map((member) => ({
      principal_id: member.principal_id,
      role: member.role,
      capabilities: [...new Set(member.capabilities)].sort(),
      created_at: member.created_at,
    }));
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}
