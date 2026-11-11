import type { FastifyInstance } from 'fastify';

import { rollbackImport } from './import-actions.ts';
import { ApiHttpError, successEnvelope } from './envelope.ts';
import { runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import { toApiObjectRecord } from './types.ts';
import { uuidParam } from './validate.ts';

// Contract v10.1: import history, record restore and import rollback. Real reversals, each
// audited inside the database transaction (RecoveryRepository). Needs object:read to list and
// object:archive to restore or roll back, the same capability that archives records.

export function registerRecoveryRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const recovery = deps.recovery;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Recovery is unavailable');
  };

  app.get('/imports', async (request, reply) => {
    const ctx = tenantContext(request);
    if (recovery === undefined) return unavailable();
    const raw = Number((request.query as { limit?: string } | undefined)?.limit ?? 20);
    const limit = Number.isInteger(raw) && raw >= 1 && raw <= 50 ? raw : 20;
    const items = await runRead(deps, ctx, 'object:read', 'import', (tx) =>
      recovery.listImports(tx, limit),
    );
    return reply.send(successEnvelope(items, ctx.requestId));
  });

  app.post('/objects/:id/restore', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (recovery === undefined) return unavailable();
    const result = await runWrite(
      deps,
      ctx,
      request,
      'restoreObject',
      'object:archive',
      'object',
      async (tx, writeCtx) => {
        const restored = await recovery.restoreObject(tx, id);
        return {
          status: 200,
          body: successEnvelope(toApiObjectRecord(restored), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/imports/:id/rollback', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (recovery === undefined) return unavailable();
    const result = await runWrite(
      deps,
      ctx,
      request,
      'rollbackImport',
      'object:archive',
      'import',
      async (tx, writeCtx) => {
        const rolled = await rollbackImport(deps, tx, writeCtx, id);
        return { status: 200, body: successEnvelope(rolled, writeCtx.requestId) };
      },
    );
    return reply.status(result.status).send(result.body);
  });
}
