import { createHash } from 'node:crypto';

import type { PoolClient } from 'pg';

import { stableStringify } from '@bc/domain';
import type { Capability, TenantTx } from '@bc/contracts';

// Internal transaction handle handed to repositories. TenantTx stays opaque
// per the domain-ports contract; the concrete object also carries the verified
// principal, request id, freshly loaded capabilities and the pooled client.
export interface ScopedTenantTx extends TenantTx {
  readonly principalId: string;
  readonly requestId: string;
  readonly capabilities: ReadonlySet<Capability>;
  readonly client: PoolClient;
}

export function asScopedTx(tx: TenantTx): ScopedTenantTx {
  const scoped = tx as ScopedTenantTx;
  if (scoped.client === undefined || scoped.principalId === undefined) {
    throw new Error('Repository called with a tx that did not come from UnitOfWork.withTenant');
  }
  return scoped;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashJson(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

export interface AuditEntry {
  readonly capability: string;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly outcome?: string;
}

// Appends one audit_events row inside the caller's tenant transaction. Failed
// writes never reach this helper because the transaction rolls back.
export async function appendAudit(tx: ScopedTenantTx, entry: AuditEntry): Promise<void> {
  await tx.client.query(
    `INSERT INTO public.audit_events
       (tenant_id, actor_id, capability, target_type, target_id, request_id,
        before_hash, after_hash, outcome)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tx.tenantId,
      tx.principalId,
      entry.capability,
      entry.targetType,
      entry.targetId ?? null,
      tx.requestId,
      entry.before === undefined ? null : hashJson(entry.before),
      entry.after === undefined ? null : hashJson(entry.after),
      entry.outcome ?? 'success',
    ],
  );
}

// Appends one outbox_events row inside the caller's tenant transaction.
export async function appendOutbox(
  tx: ScopedTenantTx,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.client.query(
    `INSERT INTO public.outbox_events (tenant_id, event_type, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [tx.tenantId, eventType, JSON.stringify(payload)],
  );
}

// Serializes writes that resolve "the latest published version of a type key"
// (object creates and custom-field publishes, M10). Transaction-scoped, so it
// releases on commit or rollback. Same advisory-lock pattern as the relation
// cardinality trigger in migration 0002.
export async function lockTypeKey(client: PoolClient, tenantId: string, typeKey: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `${tenantId}:${typeKey}`,
  ]);
}

export type ObjectVersionChange = 'created' | 'updated' | 'archived' | 'restored';

// Appends one object_versions snapshot inside the caller's tenant transaction
// (M10 record history). actor_id and request_id come from the verified tx
// context; data is the object state after the change.
export async function appendObjectVersion(
  tx: ScopedTenantTx,
  entry: {
    objectId: string;
    version: number;
    data: Record<string, unknown>;
    change: ObjectVersionChange;
  },
): Promise<void> {
  await tx.client.query(
    `INSERT INTO public.object_versions
       (tenant_id, object_id, version, data, change, actor_id, request_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
    [
      tx.tenantId,
      entry.objectId,
      entry.version,
      JSON.stringify(entry.data),
      entry.change,
      tx.principalId,
      tx.requestId,
    ],
  );
}

interface PgErrorLike {
  code?: string;
  message?: string;
}

export function pgErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as PgErrorLike).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

export function pgErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as PgErrorLike).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}
