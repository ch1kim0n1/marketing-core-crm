import { DomainError } from '@bc/contracts';
import type {
  ImportRollbackResult,
  ImportSummary,
  ObjectRecord,
  RecoveryRepository,
} from '@bc/contracts';

import { appendAudit, appendObjectVersion, appendOutbox, asScopedTx } from '../tx.ts';

const iso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

interface ObjectRow {
  id: string;
  tenant_id: string;
  type_id: string;
  data: Record<string, unknown>;
  version: string | number;
  source_ref: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

const OBJECT_COLUMNS =
  'id, tenant_id, type_id, data, version, source_ref, created_at, updated_at, deleted_at';

function toRecord(row: ObjectRow): ObjectRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    type_id: row.type_id,
    data: row.data,
    version: Number(row.version),
    source_ref: row.source_ref as ObjectRecord['source_ref'],
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    deleted_at: row.deleted_at === null ? null : iso(row.deleted_at),
  };
}

// Recovery and history (contract v10.1). Every effect runs inside the caller's tenant
// transaction and writes an audit event and an outbox event in that same transaction.
export function createRecoveryRepository(): RecoveryRepository {
  return {
    async listImports(tx, limit): Promise<ImportSummary[]> {
      const scoped = asScopedTx(tx);
      const capped = Math.max(1, Math.min(50, Math.trunc(limit)));
      const { rows } = await scoped.client.query<{
        id: string;
        state: string;
        created_at: Date | string;
        updated_at: Date | string;
        filename: string | null;
        size_bytes: string | number | null;
        rolled_back_at: string | null;
      }>(
        `SELECT j.id, j.state, j.created_at, j.updated_at,
                a.metadata->>'filename' AS filename,
                a.metadata->>'size_bytes' AS size_bytes,
                j.metadata->'rollback'->>'rolled_back_at' AS rolled_back_at
         FROM public.import_jobs j
         JOIN public.source_artifacts a ON a.tenant_id = j.tenant_id AND a.id = j.artifact_id
         WHERE j.tenant_id = $1
         ORDER BY j.created_at DESC, j.id DESC
         LIMIT $2`,
        [scoped.tenantId, capped],
      );
      return rows.map((row) => ({
        id: row.id,
        state: row.state,
        filename: row.filename ?? '',
        size_bytes: Number(row.size_bytes ?? 0),
        created_at: iso(row.created_at),
        updated_at: iso(row.updated_at),
        rolled_back_at: row.rolled_back_at,
      }));
    },

    async restoreObject(tx, id): Promise<ObjectRecord> {
      const scoped = asScopedTx(tx);
      const { rows: locked } = await scoped.client.query<ObjectRow>(
        `SELECT ${OBJECT_COLUMNS} FROM public.objects WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [scoped.tenantId, id],
      );
      const before = locked[0];
      if (before === undefined) throw new DomainError('NOT_FOUND', 'Object not found');
      if (before.deleted_at === null) return toRecord(before);
      const { rows } = await scoped.client.query<ObjectRow>(
        `UPDATE public.objects
         SET deleted_at = NULL, version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING ${OBJECT_COLUMNS}`,
        [scoped.tenantId, id],
      );
      const record = toRecord(rows[0] as ObjectRow);
      await appendObjectVersion(scoped, {
        objectId: record.id,
        version: record.version,
        data: record.data,
        change: 'restored',
      });
      await appendAudit(scoped, {
        capability: 'object:archive',
        targetType: 'object',
        targetId: record.id,
        before: { version: Number(before.version), deleted_at: iso(before.deleted_at as Date | string) },
        after: { version: record.version, deleted_at: null, action: 'restore' },
      });
      await appendOutbox(scoped, 'object.restored', {
        object_id: record.id,
        type_id: record.type_id,
        version: record.version,
      });
      return record;
    },

    async rollbackImport(tx, importId): Promise<ImportRollbackResult> {
      const scoped = asScopedTx(tx);
      const { rows: jobs } = await scoped.client.query<{ state: string; rollback: ImportRollbackResult | null }>(
        `SELECT state, metadata->'rollback' AS rollback FROM public.import_jobs
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [scoped.tenantId, importId],
      );
      const job = jobs[0];
      if (job === undefined) throw new DomainError('NOT_FOUND', 'Import not found');
      if (job.rollback !== null) return job.rollback;
      if (job.state !== 'COMPLETE') {
        throw new DomainError('INVALID_IMPORT_STATE', 'Only a finished import can be rolled back');
      }
      // Records the import created and nobody has edited since (version still 1).
      const { rows: archivedRows } = await scoped.client.query<{
        id: string;
        version: string | number;
        data: Record<string, unknown>;
      }>(
        `UPDATE public.objects o
         SET deleted_at = now(), version = o.version + 1, updated_at = now()
         WHERE o.tenant_id = $1 AND o.deleted_at IS NULL AND o.version = 1
           AND o.id IN (SELECT l.object_id FROM public.source_row_lineage l
                        WHERE l.tenant_id = $1 AND l.import_id = $2)
         RETURNING o.id, o.version, o.data`,
        [scoped.tenantId, importId],
      );
      if (archivedRows.length > 0) {
        await scoped.client.query(
          `INSERT INTO public.object_versions
             (tenant_id, object_id, version, data, change, actor_id, request_id)
           SELECT $1, v.object_id, v.version, v.data, 'archived', $3, $4
           FROM jsonb_to_recordset($2::jsonb) AS v(object_id uuid, version bigint, data jsonb)`,
          [
            scoped.tenantId,
            JSON.stringify(
              archivedRows.map((row) => ({
                object_id: row.id,
                version: Number(row.version),
                data: row.data,
              })),
            ),
            scoped.principalId,
            scoped.requestId,
          ],
        );
      }
      const { rows: keptRows } = await scoped.client.query<{ n: string }>(
        `SELECT count(*) AS n FROM public.objects o
         WHERE o.tenant_id = $1 AND o.deleted_at IS NULL
           AND o.id IN (SELECT l.object_id FROM public.source_row_lineage l
                        WHERE l.tenant_id = $1 AND l.import_id = $2)`,
        [scoped.tenantId, importId],
      );
      const result: ImportRollbackResult = {
        import_id: importId,
        archived: archivedRows.length,
        kept: Number(keptRows[0]?.n ?? 0),
        rolled_back_at: new Date().toISOString(),
      };
      await scoped.client.query(
        `UPDATE public.import_jobs
         SET metadata = metadata || jsonb_build_object('rollback', $3::jsonb), updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [scoped.tenantId, importId, JSON.stringify(result)],
      );
      await appendAudit(scoped, {
        capability: 'object:archive',
        targetType: 'import',
        targetId: importId,
        after: { action: 'rollback', archived: result.archived, kept: result.kept },
      });
      await appendOutbox(scoped, 'import.rolled_back', { import_id: importId, archived: result.archived, kept: result.kept });
      return result;
    },
  };
}
