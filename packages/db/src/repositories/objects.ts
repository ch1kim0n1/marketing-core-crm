import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type { ObjectRecord, ObjectRepository, Page } from '@bc/contracts';

import { decodeCursor, encodeCursor } from '../cursor.ts';
import { compileFilter } from '../filter.ts';
import type { SchemaValidator } from '../schema.ts';
import { appendAudit, appendOutbox, asScopedTx } from '../tx.ts';

interface ObjectRow {
  id: string;
  tenant_id: string;
  type_id: string;
  data: Record<string, unknown>;
  version: string | number;
  source_ref: Record<string, unknown> | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
  created_at_us?: string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toObjectRecord(row: ObjectRow): ObjectRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    type_id: row.type_id,
    data: row.data,
    version: Number(row.version),
    source_ref: row.source_ref,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    deleted_at: row.deleted_at === null ? null : toIso(row.deleted_at),
  };
}

const OBJECT_COLUMNS =
  'id, tenant_id, type_id, data, version, source_ref, created_at, updated_at, deleted_at';

// pg returns timestamptz as a JS Date, which truncates to milliseconds. The
// cursor needs the stored microsecond value or rows created in the same
// millisecond can repeat or skip across pages.
const OBJECT_COLUMNS_WITH_CURSOR = `${OBJECT_COLUMNS}, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us`;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

interface TypeRow {
  id: string;
  schema_json: Record<string, unknown>;
  status: string;
}

async function loadTypeForWrite(client: PoolClient, typeId: string): Promise<TypeRow> {
  const { rows } = await client.query<TypeRow>(
    `SELECT id, schema_json, status FROM public.object_types WHERE id = $1`,
    [typeId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new DomainError('NOT_FOUND', 'Object type not found');
  }
  return row;
}

export function createObjectRepository(validator: SchemaValidator): ObjectRepository {
  return {
    async create(tx, input) {
      const scoped = asScopedTx(tx);
      const type = await loadTypeForWrite(scoped.client, input.type_id);
      if (type.status !== 'published') {
        throw new DomainError('VALIDATION_ERROR', 'Objects can only be created for a published type version');
      }
      validator.validateData(type.schema_json, input.data);

      const { rows } = await scoped.client.query<ObjectRow>(
        `INSERT INTO public.objects (tenant_id, type_id, data, source_ref)
         VALUES ($1, $2, $3::jsonb, $4::jsonb)
         RETURNING ${OBJECT_COLUMNS}`,
        [
          scoped.tenantId,
          input.type_id,
          JSON.stringify(input.data),
          input.source_ref === undefined ? null : JSON.stringify(input.source_ref),
        ],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new Error('Object insert returned no row');
      }
      const record = toObjectRecord(row);
      await appendAudit(scoped, {
        capability: 'object:create',
        targetType: 'object',
        targetId: record.id,
        after: { data: record.data, version: record.version },
      });
      await appendOutbox(scoped, 'object.created', {
        object_id: record.id,
        type_id: record.type_id,
        version: record.version,
      });
      return record;
    },

    async get(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ObjectRow>(
        `SELECT ${OBJECT_COLUMNS} FROM public.objects WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toObjectRecord(row);
    },

    async list(tx, query): Promise<Page<ObjectRecord>> {
      const scoped = asScopedTx(tx);
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
      }
      const params: unknown[] = [];
      let where = 'deleted_at IS NULL';
      if (query.type_id !== undefined) {
        params.push(query.type_id);
        where += ` AND type_id = $${params.length}`;
      }
      if (query.filter !== undefined) {
        const compiled = compileFilter(query.filter, params.length + 1);
        params.push(...compiled.params);
        where += ` AND ${compiled.sql}`;
      }
      if (query.cursor !== undefined) {
        const position = decodeCursor(query.cursor);
        params.push(position.createdAt, position.id);
        where += ` AND (created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);

      const { rows } = await scoped.client.query<ObjectRow>(
        `SELECT ${OBJECT_COLUMNS_WITH_CURSOR} FROM public.objects
         WHERE ${where}
         ORDER BY created_at ASC, id ASC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toObjectRecord);
      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && lastRow !== undefined
            ? encodeCursor({
                createdAt: lastRow.created_at_us ?? toIso(lastRow.created_at),
                id: lastRow.id,
              })
            : null,
      };
    },

    async update(tx, id, input) {
      const scoped = asScopedTx(tx);
      if (input.patch === null || typeof input.patch !== 'object' || Array.isArray(input.patch)) {
        throw new DomainError('VALIDATION_ERROR', 'patch must be a JSON object');
      }
      const { rows: locked } = await scoped.client.query<ObjectRow>(
        `SELECT ${OBJECT_COLUMNS} FROM public.objects
         WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      const before = locked[0];
      if (before === undefined) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const beforeRecord = toObjectRecord(before);
      if (beforeRecord.version !== input.expectedVersion) {
        throw new DomainError(
          'VERSION_CONFLICT',
          `Expected object version ${input.expectedVersion} but found ${beforeRecord.version}`,
        );
      }

      const merged = { ...beforeRecord.data, ...input.patch };
      const type = await loadTypeForWrite(scoped.client, beforeRecord.type_id);
      validator.validateData(type.schema_json, merged);

      const { rows: updated } = await scoped.client.query<ObjectRow>(
        `UPDATE public.objects
         SET data = $2::jsonb, version = version + 1, updated_at = now()
         WHERE id = $1 AND version = $3
         RETURNING ${OBJECT_COLUMNS}`,
        [id, JSON.stringify(merged), input.expectedVersion],
      );
      const row = updated[0];
      if (row === undefined) {
        throw new DomainError('VERSION_CONFLICT', 'Object version changed during update');
      }
      const record = toObjectRecord(row);
      await appendAudit(scoped, {
        capability: 'object:update',
        targetType: 'object',
        targetId: record.id,
        before: { data: beforeRecord.data, version: beforeRecord.version },
        after: { data: record.data, version: record.version },
      });
      await appendOutbox(scoped, 'object.updated', {
        object_id: record.id,
        type_id: record.type_id,
        version: record.version,
      });
      return record;
    },

    async archive(tx, id, expectedVersion) {
      const scoped = asScopedTx(tx);
      const { rows: locked } = await scoped.client.query<ObjectRow>(
        `SELECT ${OBJECT_COLUMNS} FROM public.objects
         WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      const before = locked[0];
      if (before === undefined) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const beforeRecord = toObjectRecord(before);
      if (beforeRecord.version !== expectedVersion) {
        throw new DomainError(
          'VERSION_CONFLICT',
          `Expected object version ${expectedVersion} but found ${beforeRecord.version}`,
        );
      }

      const { rows: updated } = await scoped.client.query<ObjectRow>(
        `UPDATE public.objects
         SET deleted_at = now(), version = version + 1, updated_at = now()
         WHERE id = $1 AND version = $2
         RETURNING ${OBJECT_COLUMNS}`,
        [id, expectedVersion],
      );
      const row = updated[0];
      if (row === undefined) {
        throw new DomainError('VERSION_CONFLICT', 'Object version changed during archive');
      }
      const record = toObjectRecord(row);
      await appendAudit(scoped, {
        capability: 'object:archive',
        targetType: 'object',
        targetId: record.id,
        before: { data: beforeRecord.data, version: beforeRecord.version, deleted_at: null },
        after: { data: record.data, version: record.version, deleted_at: record.deleted_at },
      });
      await appendOutbox(scoped, 'object.archived', {
        object_id: record.id,
        type_id: record.type_id,
        version: record.version,
      });
      return record;
    },
  };
}
