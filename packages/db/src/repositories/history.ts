import { DomainError } from '@bc/contracts';
import type { HistoryRepository, ObjectLineage, ObjectVersion } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

const iso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

const MAX_LIMIT = 200;

interface VersionRow {
  object_id: string;
  version: string | number;
  data: Record<string, unknown>;
  change: ObjectVersion['change'];
  actor_id: string | null;
  created_at: Date | string;
}

interface LineageRow {
  import_id: string;
  filename: string | null;
  artifact_sha256: string;
  table_key: string;
  row_number: string | number;
  mapping_revision: string | number;
  imported_at: Date | string;
  field_sources: Record<string, string>;
  payload: Record<string, unknown>;
}

// staging_rows.payload is { source: <raw values>, data: <mapped data> } for
// validated rows and the raw values object otherwise. Lineage reports the raw
// source row, so unwrap `source` when present.
function sourceRowOf(payload: Record<string, unknown>): Record<string, unknown> {
  const source = payload.source;
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    return source as Record<string, unknown>;
  }
  return payload;
}

// Record history and import lineage (M10). Both reads are tenant scoped by RLS;
// an archived object still counts as existing.
export function createHistoryRepository(): HistoryRepository {
  return {
    async listVersions(tx, objectId, limit): Promise<ObjectVersion[]> {
      const scoped = asScopedTx(tx);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${MAX_LIMIT}`);
      }
      const exists = await scoped.client.query(
        'SELECT 1 FROM public.objects WHERE id = $1',
        [objectId],
      );
      if (exists.rows.length === 0) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const { rows } = await scoped.client.query<VersionRow>(
        `SELECT object_id, version, data, change, actor_id, created_at
         FROM public.object_versions
         WHERE object_id = $1
         ORDER BY version DESC
         LIMIT $2`,
        [objectId, limit],
      );
      return rows.map((row) => ({
        object_id: row.object_id,
        version: Number(row.version),
        data: row.data,
        change: row.change,
        actor_id: row.actor_id,
        created_at: iso(row.created_at),
      }));
    },

    async lineage(tx, objectId): Promise<ObjectLineage | null> {
      const scoped = asScopedTx(tx);
      const exists = await scoped.client.query(
        'SELECT 1 FROM public.objects WHERE id = $1',
        [objectId],
      );
      if (exists.rows.length === 0) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const { rows } = await scoped.client.query<LineageRow>(
        `SELECT l.field_sources, l.created_at AS imported_at,
                j.id AS import_id,
                COALESCE(a.metadata->>'filename', '') AS filename,
                a.sha256 AS artifact_sha256,
                s.table_key, s.row_number, s.payload,
                mr.revision AS mapping_revision
         FROM public.source_row_lineage l
         JOIN public.staging_rows s
           ON s.tenant_id = l.tenant_id AND s.id = l.staging_row_id
         JOIN public.import_jobs j
           ON j.tenant_id = l.tenant_id AND j.id = l.import_id
         JOIN public.source_artifacts a
           ON a.tenant_id = j.tenant_id AND a.id = j.artifact_id
         JOIN public.mapping_revisions mr
           ON mr.tenant_id = l.tenant_id AND mr.id = l.mapping_revision_id
         WHERE l.object_id = $1
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT 1`,
        [objectId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        import_id: row.import_id,
        filename: row.filename ?? '',
        artifact_sha256: row.artifact_sha256,
        table_key: row.table_key,
        row_number: Number(row.row_number),
        mapping_revision: Number(row.mapping_revision),
        imported_at: iso(row.imported_at),
        field_sources: row.field_sources,
        source_row: sourceRowOf(row.payload),
      };
    },
  };
}
