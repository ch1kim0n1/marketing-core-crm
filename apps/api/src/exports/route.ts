import { createHash, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { DomainError, type TenantContext } from '@bc/contracts';

import { successEnvelope, type ErrorDetail } from '../envelope.ts';
import { runRead, runWrite, tenantContext, type ApiDeps } from '../routes.ts';
import { isPlainObject, uuidParam, validationFailed } from '../validate.ts';
import type { ApiExportJob } from '../types.ts';
import {
  buildExportArchive,
  ExportTooLargeError,
  type ExportFormat,
  type ExportJobSpec,
} from './build.ts';

// POST/GET /v1/exports (assistant-export-members contract). POST writes
// job.json (QUEUED) through the artifact store and returns the job at once;
// the archive is built in the background of the same process (RUNNING, then
// READY or FAILED). GET reads job.json by the tenant-prefixed key so other
// tenants and unknown ids get 404.

const DOWNLOAD_URL_TTL_SEC = 900;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;

type ExportState = 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';

const EXPORT_STATES: ReadonlySet<string> = new Set([
  'QUEUED',
  'RUNNING',
  'READY',
  'FAILED',
  'EXPIRED',
]);

interface ExportJobFile {
  id: string;
  state: ExportState;
  readonly format: ExportFormat;
  readonly include_schema: boolean;
  readonly include_relations: boolean;
  readonly created_at: string;
  checksum_sha256: string | null;
  error?: string;
}

export interface ExportCreateInput {
  readonly format: ExportFormat;
  readonly include_schema: boolean;
  readonly include_relations: boolean;
}

export function parseExportCreate(body: unknown): ExportCreateInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'format' && key !== 'include_schema' && key !== 'include_relations') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const format = body.format;
  if (format !== 'jsonl' && format !== 'csv_bundle') {
    errors.push({ path: 'format', reason: format === undefined ? 'required' : 'invalid' });
  }
  const includeSchema = body.include_schema;
  if (typeof includeSchema !== 'boolean') {
    errors.push({ path: 'include_schema', reason: includeSchema === undefined ? 'required' : 'invalid' });
  }
  const includeRelations = body.include_relations;
  if (typeof includeRelations !== 'boolean') {
    errors.push({ path: 'include_relations', reason: includeRelations === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return {
    format: format as ExportFormat,
    include_schema: includeSchema as boolean,
    include_relations: includeRelations as boolean,
  };
}

function jobKey(tenantId: string, exportId: string): string {
  return `tenant/${tenantId}/exports/${exportId}/job.json`;
}

function zipKey(tenantId: string, exportId: string): string {
  return `tenant/${tenantId}/exports/${exportId}/export.zip`;
}

function specFor(tenantId: string, file: ExportJobFile): ExportJobSpec {
  return {
    id: file.id,
    tenantId,
    format: file.format,
    includeSchema: file.include_schema,
    includeRelations: file.include_relations,
    createdAt: file.created_at,
  };
}

async function readAll(deps: ApiDeps, key: string): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of deps.artifacts.read(key)) {
    chunks.push(chunk);
  }
  if (chunks.length === 0) return null;
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readJobFile(
  deps: ApiDeps,
  tenantId: string,
  exportId: string,
): Promise<ExportJobFile | null> {
  const bytes = await readAll(deps, jobKey(tenantId, exportId));
  if (bytes === null) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      typeof record.state !== 'string' ||
      !EXPORT_STATES.has(record.state) ||
      (record.format !== 'jsonl' && record.format !== 'csv_bundle') ||
      typeof record.include_schema !== 'boolean' ||
      typeof record.include_relations !== 'boolean' ||
      typeof record.created_at !== 'string'
    ) {
      return null;
    }
    return {
      id: record.id,
      state: record.state as ExportState,
      format: record.format,
      include_schema: record.include_schema,
      include_relations: record.include_relations,
      created_at: record.created_at,
      checksum_sha256: typeof record.checksum_sha256 === 'string' ? record.checksum_sha256 : null,
      ...(typeof record.error === 'string' ? { error: record.error } : {}),
    };
  } catch {
    return null;
  }
}

async function writeJobFile(deps: ApiDeps, tenantId: string, file: ExportJobFile): Promise<void> {
  await deps.artifacts.put(
    jobKey(tenantId, file.id),
    new TextEncoder().encode(JSON.stringify(file, null, 2) + '\n'),
  );
}

function expiresAtIso(createdAt: string): string {
  return new Date(Date.parse(createdAt) + JOB_TTL_MS).toISOString();
}

function isExpired(file: ExportJobFile, now: Date): boolean {
  return file.state === 'READY' && now.getTime() > Date.parse(file.created_at) + JOB_TTL_MS;
}

async function toApiExportJob(
  deps: ApiDeps,
  tenantId: string,
  file: ExportJobFile,
  now: Date,
): Promise<ApiExportJob> {
  const state: ExportState = isExpired(file, now) ? 'EXPIRED' : file.state;
  const hasArchive = state === 'READY' || state === 'EXPIRED';
  let downloadUrl: string | null = null;
  if (state === 'READY') {
    const download = await deps.artifacts.createDownloadUrl(
      zipKey(tenantId, file.id),
      DOWNLOAD_URL_TTL_SEC,
    );
    downloadUrl = download.url;
  }
  return {
    id: file.id,
    state,
    download_url: downloadUrl,
    checksum_sha256: hasArchive ? file.checksum_sha256 : null,
    expires_at: hasArchive ? expiresAtIso(file.created_at) : null,
  };
}

export function registerExportRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const builds = new Map<string, Promise<void>>();
  const now = (): Date => deps.now?.() ?? new Date();

  async function runBuild(ctx: TenantContext, spec: ExportJobSpec): Promise<void> {
    const base = {
      id: spec.id,
      format: spec.format,
      include_schema: spec.includeSchema,
      include_relations: spec.includeRelations,
      created_at: spec.createdAt,
      checksum_sha256: null,
    };
    try {
      await writeJobFile(deps, spec.tenantId, { ...base, state: 'RUNNING' });
      const built = await buildExportArchive(deps, ctx, spec);
      const checksum = createHash('sha256').update(built.zip).digest('hex');
      await deps.artifacts.put(zipKey(spec.tenantId, spec.id), built.zip);
      await writeJobFile(deps, spec.tenantId, {
        ...base,
        state: 'READY',
        checksum_sha256: checksum,
      });
    } catch (error) {
      app.log.error(
        {
          export_id: spec.id,
          tenant_id: spec.tenantId,
          error: error instanceof Error ? error.name : 'unknown',
        },
        'export build failed',
      );
      await writeJobFile(deps, spec.tenantId, {
        ...base,
        state: 'FAILED',
        checksum_sha256: null,
        error: error instanceof ExportTooLargeError ? 'object_limit_exceeded' : 'build_failed',
      }).catch(() => {});
    }
  }

  function ensure(ctx: TenantContext, spec: ExportJobSpec): void {
    if (builds.has(spec.id)) return;
    builds.set(spec.id, runBuild(ctx, spec));
  }

  app.post('/exports', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseExportCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createExport',
      'object:read',
      'export',
      async (tx, writeCtx) => {
        const id = randomUUID();
        const createdAt = now().toISOString();
        const spec: ExportJobSpec = {
          id,
          tenantId: writeCtx.tenantId,
          format: input.format,
          includeSchema: input.include_schema,
          includeRelations: input.include_relations,
          createdAt,
        };
        await writeJobFile(deps, writeCtx.tenantId, {
          id,
          state: 'QUEUED',
          format: spec.format,
          include_schema: spec.includeSchema,
          include_relations: spec.includeRelations,
          created_at: createdAt,
          checksum_sha256: null,
        });
        ensure(writeCtx, spec);
        return {
          status: 200,
          body: successEnvelope(
            {
              id,
              state: 'QUEUED',
              download_url: null,
              checksum_sha256: null,
              expires_at: null,
            } satisfies ApiExportJob,
            writeCtx.requestId,
          ),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/exports/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    // Capability check inside the tenant transaction; artifact reads need no tx.
    await runRead(deps, ctx, 'object:read', 'export', async () => undefined);
    const file = await readJobFile(deps, ctx.tenantId, id);
    if (file === null) {
      throw new DomainError('NOT_FOUND', 'Export not found');
    }
    const job = await toApiExportJob(deps, ctx.tenantId, file, now());
    if (file.state === 'QUEUED' || file.state === 'RUNNING') {
      // Re-kicks a build lost to a restart; deduped by the in-flight map.
      ensure(ctx, specFor(ctx.tenantId, file));
    }
    if (file.state === 'READY' && isExpired(file, now())) {
      await writeJobFile(deps, ctx.tenantId, { ...file, state: 'EXPIRED' }).catch(() => {});
    }
    return reply.send(successEnvelope(job, ctx.requestId));
  });
}
