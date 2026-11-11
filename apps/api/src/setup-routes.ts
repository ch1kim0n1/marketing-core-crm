import type { FastifyInstance } from 'fastify';
import { DomainError, type SetupItem, type TenantTx } from '@bc/contracts';

import { successEnvelope } from './envelope.ts';
import { requireCapability, runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import {
  advanceSetupRun,
  setupRunView,
  undoSetupRun,
  type SetupRunView,
} from './setup/orchestrator.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// M11d setup routes (contract v16 section 3). The browser creates the imports
// first, then posts their ids here; the orchestrator drives each import
// through the normal pipeline and this file only reads state back.

const MAX_IMPORT_IDS = 10;

function parseSetupRunCreate(body: unknown): { import_ids: string[] } {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: Array<{ path: string; reason: string }> = [];
  for (const key of Object.keys(body)) {
    if (key !== 'import_ids') errors.push({ path: key, reason: 'unexpected_field' });
  }
  const ids = body.import_ids;
  let parsed: string[] | undefined;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IMPORT_IDS) {
    errors.push({ path: 'import_ids', reason: `must have between 1 and ${MAX_IMPORT_IDS} items` });
  } else if (new Set(ids).size !== ids.length) {
    errors.push({ path: 'import_ids', reason: 'must not contain duplicates' });
  } else {
    const uuidPattern =
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    if (ids.every((id) => typeof id === 'string' && uuidPattern.test(id))) {
      parsed = ids as string[];
    } else {
      errors.push({ path: 'import_ids', reason: 'invalid' });
    }
  }
  if (errors.length > 0 || parsed === undefined) validationFailed(errors);
  return { import_ids: parsed as string[] };
}

function parseLimitQuery(raw: unknown): number {
  if (raw === undefined) return 10;
  const value = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > 20) {
    validationFailed([{ path: 'limit', reason: 'invalid' }]);
  }
  return value as number;
}

// Label and source for one setup item, from the import job and its artifact.
// Connector imports get a "HubSpot contacts" style label parsed from the
// deterministic artifact file name; everything else uses the file name.
async function itemLabelAndSource(
  deps: ApiDeps,
  tx: TenantTx,
  importId: string,
): Promise<{ label: string; source: SetupItem['source'] }> {
  const job = await deps.imports.getJob(tx, importId);
  if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
  const artifact = await deps.imports.getArtifact(tx, job.artifact_id);
  const filename =
    typeof artifact?.metadata.filename === 'string' ? artifact.metadata.filename : 'import';
  // Connector sync jobs carry the provider in job metadata (worker sync.ts);
  // it is not part of the typed ImportJobMetadata shape.
  const connector = (job.metadata as Record<string, unknown>).connector;
  if (connector === 'hubspot' || connector === 'pipedrive') {
    const provider = connector === 'hubspot' ? 'HubSpot' : 'Pipedrive';
    // Worker file names look like hubspot-contacts-2026-01-31.csv.
    const stem = filename.replace(/\.csv$/i, '');
    const parts = stem.split('-');
    const table = parts.length > 2 ? parts.slice(1, -1).join('-') : parts.slice(1).join('-');
    const clean = table.replace(/-/g, ' ').trim();
    return {
      label: clean.length > 0 ? `${provider} ${clean}` : `${provider} import`,
      source: connector,
    };
  }
  return { label: filename, source: 'file' };
}

export function registerSetupRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.post('/setup/runs', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseSetupRunCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createSetupRun',
      'import:create',
      'setup_run',
      async (tx, writeCtx) => {
        requireCapability(deps, tx, writeCtx, 'import:approve', 'setup_run');
        requireCapability(deps, tx, writeCtx, 'import:execute', 'setup_run');
        if (deps.setup === undefined) {
          throw new DomainError('NOT_CONFIGURED', 'Setup is not configured.');
        }
        const items: Array<{ import_id: string; label: string; source: SetupItem['source'] }> = [];
        for (const importId of input.import_ids) {
          const { label, source } = await itemLabelAndSource(deps, tx, importId);
          items.push({ import_id: importId, label, source });
        }
        const run = await deps.setup.create(tx, items);
        // One advance pass inside the same transaction so the response already
        // reflects whatever the rules could do immediately.
        const advanced = await advanceSetupRun(deps, tx, writeCtx, run);
        const view: SetupRunView = await setupRunView(deps, tx, advanced);
        return { status: 200, body: successEnvelope(view, writeCtx.requestId) };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/setup/runs', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const limit = parseLimitQuery((query as Record<string, unknown>).limit);
    const runs = await runRead(deps, ctx, 'import:create', 'setup_run', async (tx) => {
      if (deps.setup === undefined) {
        throw new DomainError('NOT_CONFIGURED', 'Setup is not configured.');
      }
      return deps.setup.list(tx, limit);
    });
    const views: SetupRunView[] = runs.map((run) => ({ ...run, readiness: null, suggestions: [] }));
    return reply.send(successEnvelope(views, ctx.requestId));
  });

  app.get('/setup/runs/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const view = await runRead(deps, ctx, 'import:create', 'setup_run', async (tx) => {
      if (deps.setup === undefined) {
        throw new DomainError('NOT_CONFIGURED', 'Setup is not configured.');
      }
      const run = await deps.setup.get(tx, id);
      if (run === null) throw new DomainError('NOT_FOUND', 'Setup run not found');
      // Read-only refresh: terminal states sync from the imports, nothing else moves.
      const refreshed = await advanceSetupRun(deps, tx, ctx, run, { actions: false });
      return setupRunView(deps, tx, refreshed);
    });
    return reply.send(successEnvelope(view, ctx.requestId));
  });

  app.post('/setup/runs/:id/undo', async (request, reply) => {
    const ctx = tenantContext(request);
    // Sign-in token only: API keys can never undo a setup run.
    if (ctx.keyScope !== undefined) {
      throw new DomainError('FORBIDDEN', 'API keys cannot undo a setup run.');
    }
    const id = uuidParam(request.params, 'id');
    const result = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'import:execute', 'setup_run');
      if (deps.setup === undefined) {
        throw new DomainError('NOT_CONFIGURED', 'Setup is not configured.');
      }
      const run = await deps.setup.get(tx, id);
      if (run === null) throw new DomainError('NOT_FOUND', 'Setup run not found');
      if (run.state !== 'DONE' && run.state !== 'NEEDS_REVIEW') {
        throw new DomainError('CONFLICT', 'Only a finished setup run can be undone');
      }
      const undone = await undoSetupRun(deps, tx, ctx, run);
      const view: SetupRunView = await setupRunView(deps, tx, undone);
      return { status: 200, body: successEnvelope(view, ctx.requestId) };
    });
    return reply.status(result.status).send(result.body);
  });
}
