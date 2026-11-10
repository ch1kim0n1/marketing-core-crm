import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type { AuditEvent, AuditReader, Page, TenantTx } from '@bc/contracts';

import { decodeCursor, encodeCursor } from '../cursor.ts';
import { asScopedTx } from '../tx.ts';

interface AuditRow {
  id: string;
  actor_id: string | null;
  capability: string;
  target_type: string;
  target_id: string | null;
  request_id: string;
  outcome: string;
  created_at: Date | string;
  created_at_us?: string;
}

function toAuditEvent(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    actor_id: row.actor_id,
    capability: row.capability,
    target_type: row.target_type,
    target_id: row.target_id,
    request_id: row.request_id,
    outcome: row.outcome,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

// created_at_us keeps microsecond precision for the keyset cursor; the Date
// returned by pg is truncated to milliseconds.
const AUDIT_COLUMNS =
  'id, actor_id, capability, target_type, target_id, request_id, outcome, created_at, ' +
  `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us`;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

// Read side of public.audit_events. Newest first, keyset pagination on
// (created_at DESC, id DESC). Authorization (audit:read) is enforced by the
// caller through the Authorizer port before this runs.
export function createAuditReader(): AuditReader {
  return {
    async list(tx: TenantTx, query): Promise<Page<AuditEvent>> {
      const scoped = asScopedTx(tx);
      const client: PoolClient = scoped.client;
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
        throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
      }

      const params: unknown[] = [];
      let where = '';
      if (query.resource_id !== undefined) {
        params.push(query.resource_id);
        where += ` AND target_id = $${params.length}`;
      }
      if (query.cursor !== undefined) {
        const position = decodeCursor(query.cursor);
        params.push(position.createdAt, position.id);
        where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
      }
      params.push(limit + 1);

      const { rows } = await client.query<AuditRow>(
        `SELECT ${AUDIT_COLUMNS} FROM public.audit_events
         WHERE TRUE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toAuditEvent);
      const lastRow = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && lastRow !== undefined
            ? encodeCursor({
                createdAt:
                  lastRow.created_at_us ??
                  (lastRow.created_at instanceof Date
                    ? lastRow.created_at.toISOString()
                    : new Date(lastRow.created_at).toISOString()),
                id: lastRow.id,
              })
            : null,
      };
    },
  };
}
