import { DomainError } from '@bc/contracts';
import type { Relation, RelationRepository } from '@bc/contracts';

import { appendAudit, appendOutbox, asScopedTx, pgErrorCode, pgErrorMessage } from '../tx.ts';

interface RelationRow {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
  created_at: Date | string;
}

function toRelation(row: RelationRow): Relation {
  return {
    id: row.id,
    relation_type_id: row.relation_type_id,
    source_id: row.source_id,
    target_id: row.target_id,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

// The enforce_relation_type_and_cardinality trigger (migration 0002) is the
// authoritative check for endpoint types and cardinality. Its messages are
// mapped to domain errors here; anything else propagates unchanged.
function mapRelationTriggerError(error: unknown): never {
  const code = pgErrorCode(error);
  const message = pgErrorMessage(error);
  if (code === '23503') {
    throw new DomainError('NOT_FOUND', 'Referenced object, relation type or tenant row not found');
  }
  if (code === '23505') {
    throw new DomainError('VALIDATION_ERROR', 'An identical relation already exists');
  }
  if (code === 'P0001') {
    if (message.includes('Missing relation type')) {
      throw new DomainError('NOT_FOUND', 'Relation type not found');
    }
    if (message.includes('Missing/archived')) {
      throw new DomainError('NOT_FOUND', 'Relation endpoint object not found');
    }
    if (message.includes('endpoint type mismatch')) {
      throw new DomainError('VALIDATION_ERROR', 'Relation endpoints do not match the relation type');
    }
    if (message.includes('cardinality')) {
      throw new DomainError('VALIDATION_ERROR', 'Relation would exceed the allowed cardinality');
    }
  }
  throw error;
}

export function createRelationRepository(): RelationRepository {
  return {
    async create(tx, input) {
      const scoped = asScopedTx(tx);

      const { rows: typeRows } = await scoped.client.query<{ id: string }>(
        `SELECT id FROM public.relation_types WHERE id = $1`,
        [input.relation_type_id],
      );
      if (typeRows[0] === undefined) {
        throw new DomainError('NOT_FOUND', 'Relation type not found');
      }

      // RLS hides objects from other tenants, so a cross-tenant endpoint
      // surfaces here as NOT_FOUND before the insert is even attempted.
      const { rows: objectRows } = await scoped.client.query<{ id: string }>(
        `SELECT id FROM public.objects WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [[input.source_id, input.target_id]],
      );
      if (objectRows.length !== new Set([input.source_id, input.target_id]).size) {
        throw new DomainError('NOT_FOUND', 'Relation endpoint object not found');
      }

      let row: RelationRow | undefined;
      try {
        const { rows } = await scoped.client.query<RelationRow>(
          `INSERT INTO public.object_relations
             (tenant_id, relation_type_id, source_id, target_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id, relation_type_id, source_id, target_id, created_at`,
          [scoped.tenantId, input.relation_type_id, input.source_id, input.target_id],
        );
        row = rows[0];
      } catch (error) {
        mapRelationTriggerError(error);
      }
      if (row === undefined) {
        throw new Error('Relation insert returned no row');
      }
      const relation = toRelation(row);
      await appendAudit(scoped, {
        capability: 'relation:create',
        targetType: 'object_relation',
        targetId: relation.id,
        after: relation,
      });
      await appendOutbox(scoped, 'relation.created', {
        relation_id: relation.id,
        relation_type_id: relation.relation_type_id,
        source_id: relation.source_id,
        target_id: relation.target_id,
      });
      return relation;
    },

    async delete(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<RelationRow>(
        `DELETE FROM public.object_relations
         WHERE id = $1
         RETURNING id, relation_type_id, source_id, target_id, created_at`,
        [id],
      );
      const deleted = rows[0];
      if (deleted === undefined) {
        throw new DomainError('NOT_FOUND', 'Relation not found');
      }
      const relation = toRelation(deleted);
      await appendAudit(scoped, {
        capability: 'relation:delete',
        targetType: 'object_relation',
        targetId: relation.id,
        before: relation,
      });
      await appendOutbox(scoped, 'relation.deleted', {
        relation_id: relation.id,
        relation_type_id: relation.relation_type_id,
        source_id: relation.source_id,
        target_id: relation.target_id,
      });
      return relation;
    },

    async listForObject(tx, objectId) {
      const scoped = asScopedTx(tx);
      // The object may appear as source or target; the join pins the OTHER
      // endpoint and requires it to be live. Newest first, capped at 200.
      const { rows } = await scoped.client.query<RelationRow>(
        `SELECT r.id, r.relation_type_id, r.source_id, r.target_id, r.created_at
         FROM public.object_relations r
         JOIN public.objects o
           ON o.tenant_id = r.tenant_id
          AND o.deleted_at IS NULL
          AND ((r.source_id = $1 AND o.id = r.target_id)
            OR (r.target_id = $1 AND o.id = r.source_id))
         WHERE r.source_id = $1 OR r.target_id = $1
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT 200`,
        [objectId],
      );
      return rows.map(toRelation);
    },
  };
}
