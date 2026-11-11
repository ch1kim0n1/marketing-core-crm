import type { FastifyInstance } from 'fastify';
import type { DiagnosticSnapshot, TenantTx } from '@bc/contracts';

import { ApiHttpError, successEnvelope } from './envelope.ts';
import { requireCapability, runRead, tenantContext, type ApiDeps } from './routes.ts';
import { scoreReadiness, type ScoredReadiness } from './diagnostics/score.ts';

// M11c readiness routes (contract v15, CONTRACTS section 4). GET computes the
// report from the live counts plus the last 10 saved snapshots; POST saves a
// snapshot of the current levels for the trend. Examples carry record names
// and emails, so the route requires object:read; saving needs audit:read.

function unavailable(what: string): never {
  throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', `${what} are unavailable`);
}

async function buildReport(
  deps: ApiDeps,
  tx: TenantTx,
): Promise<ScoredReadiness & { generated_at: string; history: DiagnosticSnapshot[] }> {
  const diagnostics = deps.diagnostics;
  if (diagnostics === undefined) unavailable('Diagnostics');
  const now = deps.now?.() ?? new Date();
  const raw = await diagnostics.collect(tx, now);
  const scored = scoreReadiness(raw);
  const snapshots = await diagnostics.listSnapshots(tx, 10);
  return {
    generated_at: now.toISOString(),
    ...scored,
    history: snapshots,
  };
}

export function registerDiagnosticsRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get('/diagnostics/readiness', async (request, reply) => {
    const ctx = tenantContext(request);
    const report = await runRead(deps, ctx, 'object:read', 'diagnostic_snapshot', (tx) =>
      buildReport(deps, tx),
    );
    return reply.send(successEnvelope(report, ctx.requestId));
  });

  app.post('/diagnostics/readiness/snapshots', async (request, reply) => {
    const ctx = tenantContext(request);
    if (deps.diagnostics === undefined) unavailable('Diagnostics');
    const diagnostics = deps.diagnostics;
    const snapshot = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'audit:read', 'diagnostic_snapshot');
      const now = deps.now?.() ?? new Date();
      const raw = await diagnostics.collect(tx, now);
      const scored = scoreReadiness(raw);
      const areas: Record<string, number | null> = {};
      for (const area of scored.areas) {
        areas[area.key] = area.level;
      }
      return diagnostics.saveSnapshot(tx, {
        overall_level: scored.overall_level,
        areas,
      });
    });
    return reply.send(successEnvelope(snapshot, ctx.requestId));
  });
}
