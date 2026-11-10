import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type { ObjectType, ObjectTypeRepository, TenantTx } from '@bc/contracts';

import type { SchemaValidator } from '../schema.ts';
import { appendAudit, appendOutbox, asScopedTx, pgErrorCode } from '../tx.ts';

interface ObjectTypeRow {
  id: string;
  tenant_id: string;
  key: string;
  version: number;
  schema_json: Record<string, unknown>;
  status: 'draft' | 'published' | 'retired';
}

function toObjectType(row: ObjectTypeRow): ObjectType {
  return {
    id: row.id,
    key: row.key,
    version: row.version,
    schema_json: row.schema_json,
    status: row.status,
  };
}

const OBJECT_TYPE_COLUMNS = 'id, tenant_id, key, version, schema_json, status';

async function findById(client: PoolClient, id: string): Promise<ObjectTypeRow | null> {
  const { rows } = await client.query<ObjectTypeRow>(
    `SELECT ${OBJECT_TYPE_COLUMNS} FROM public.object_types WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export function createObjectTypeRepository(validator: SchemaValidator): ObjectTypeRepository {
  return {
    async createDraft(tx: TenantTx, input) {
      const scoped = asScopedTx(tx);
      const key = input.key.trim();
      if (key === '') {
        throw new DomainError('VALIDATION_ERROR', 'Object type key must not be empty');
      }
      if (input.schema_json === null || typeof input.schema_json !== 'object' || Array.isArray(input.schema_json)) {
        throw new DomainError('VALIDATION_ERROR', 'schema_json must be a JSON object');
      }

      // Version is max(version)+1 per (tenant, key). A concurrent createDraft for
      // the same key can collide on the unique constraint; retry a few times.
      let row: ObjectTypeRow | null = null;
      for (let attempt = 0; attempt < 3 && row === null; attempt += 1) {
        try {
          const { rows } = await scoped.client.query<ObjectTypeRow>(
            `INSERT INTO public.object_types (tenant_id, key, version, schema_json, status)
             VALUES (
               $1, $2,
               COALESCE((SELECT MAX(version) FROM public.object_types
                         WHERE tenant_id = $1 AND key = $2), 0) + 1,
               $3::jsonb, 'draft'
             )
             RETURNING ${OBJECT_TYPE_COLUMNS}`,
            [scoped.tenantId, key, JSON.stringify(input.schema_json)],
          );
          row = rows[0] ?? null;
        } catch (error) {
          if (pgErrorCode(error) !== '23505' || attempt === 2) throw error;
        }
      }
      if (row === null) {
        throw new DomainError('VALIDATION_ERROR', 'Could not allocate an object type version');
      }

      const objectType = toObjectType(row);
      await appendAudit(scoped, {
        capability: 'schema:write',
        targetType: 'object_type',
        targetId: objectType.id,
        after: objectType,
      });
      await appendOutbox(scoped, 'object_type.draft_created', {
        object_type_id: objectType.id,
        key: objectType.key,
        version: objectType.version,
      });
      return objectType;
    },

    async publish(tx: TenantTx, id: string, expectedVersion: number) {
      const scoped = asScopedTx(tx);
      const { rows: locked } = await scoped.client.query<ObjectTypeRow>(
        `SELECT ${OBJECT_TYPE_COLUMNS} FROM public.object_types WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = locked[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      if (row.version !== expectedVersion) {
        throw new DomainError(
          'VERSION_CONFLICT',
          `Expected object type version ${expectedVersion} but found ${row.version}`,
        );
      }
      if (row.status === 'published') {
        return toObjectType(row);
      }
      if (row.status === 'retired') {
        throw new DomainError('VERSION_CONFLICT', 'A retired object type version cannot be published');
      }
      validator.assertSchemaCompiles(row.schema_json);

      const { rows: updated } = await scoped.client.query<ObjectTypeRow>(
        `UPDATE public.object_types SET status = 'published'
         WHERE id = $1 AND status = 'draft'
         RETURNING ${OBJECT_TYPE_COLUMNS}`,
        [id],
      );
      const publishedRow = updated[0];
      if (publishedRow === undefined) {
        throw new DomainError('VERSION_CONFLICT', 'Object type version changed during publish');
      }
      const objectType = toObjectType(publishedRow);
      await appendAudit(scoped, {
        capability: 'schema:write',
        targetType: 'object_type',
        targetId: objectType.id,
        before: { ...toObjectType(row), status: 'draft' },
        after: objectType,
      });
      await appendOutbox(scoped, 'object_type.published', {
        object_type_id: objectType.id,
        key: objectType.key,
        version: objectType.version,
      });
      return objectType;
    },

    async getById(tx: TenantTx, id: string) {
      const scoped = asScopedTx(tx);
      const row = await findById(scoped.client, id);
      return row === null ? null : toObjectType(row);
    },

    async getPublished(tx: TenantTx, key: string, version: number) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ObjectTypeRow>(
        `SELECT ${OBJECT_TYPE_COLUMNS} FROM public.object_types
         WHERE key = $1 AND version = $2 AND status = 'published'`,
        [key, version],
      );
      const row = rows[0];
      return row === undefined ? null : toObjectType(row);
    },

    async listPublished(tx: TenantTx) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ObjectTypeRow>(
        `SELECT ${OBJECT_TYPE_COLUMNS} FROM public.object_types
         WHERE status = 'published' ORDER BY key, version`,
      );
      return rows.map(toObjectType);
    },

    async list(tx: TenantTx, query: { status?: ObjectType['status'] }) {
      const scoped = asScopedTx(tx);
      const params: unknown[] = [];
      let where = '';
      if (query.status !== undefined) {
        params.push(query.status);
        where = 'WHERE status = $1';
      }
      const { rows } = await scoped.client.query<ObjectTypeRow>(
        `SELECT ${OBJECT_TYPE_COLUMNS} FROM public.object_types ${where}
         ORDER BY key, version`,
        params,
      );
      return rows.map(toObjectType);
    },
  };
}
