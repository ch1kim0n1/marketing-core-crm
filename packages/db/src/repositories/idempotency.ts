import { DomainError } from '@bc/contracts';
import type { IdempotencyKey, IdempotencyStore, StoredResponse, TenantTx } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

interface IdempotencyRow {
  payload_sha256: string;
  response_code: number | null;
  response_body: unknown;
  state: string;
  expires_at: Date | string;
}

function isExpired(expiresAt: Date | string): boolean {
  const time = expiresAt instanceof Date ? expiresAt.getTime() : new Date(expiresAt).getTime();
  return time <= Date.now();
}

// Durable idempotency ledger on public.idempotency_keys (migration 0002).
// lookup returns the stored response only for a completed, unexpired row with
// a matching payload hash; a different payload on a live key is a conflict.
export function createIdempotencyStore(ttlMs: number = DEFAULT_TTL_MS): IdempotencyStore {
  return {
    async lookup(tx: TenantTx, key: IdempotencyKey) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<IdempotencyRow>(
        `SELECT payload_sha256, response_code, response_body, state, expires_at
         FROM public.idempotency_keys
         WHERE tenant_id = $1 AND principal_id = $2 AND operation = $3 AND idempotency_key = $4`,
        [scoped.tenantId, key.principalId, key.operation, key.key],
      );
      const row = rows[0];
      if (row === undefined || isExpired(row.expires_at)) {
        return null;
      }
      if (row.payload_sha256 !== key.payloadSha256) {
        throw new DomainError(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with a different payload',
        );
      }
      if (row.state !== 'COMPLETED' || row.response_code === null) {
        return null;
      }
      const response: StoredResponse = { status: row.response_code, body: row.response_body };
      return response;
    },

    async save(tx: TenantTx, key: IdempotencyKey, response: StoredResponse) {
      const scoped = asScopedTx(tx);
      const expiresAt = new Date(Date.now() + ttlMs);
      const { rows } = await scoped.client.query<{ id: string }>(
        `INSERT INTO public.idempotency_keys
           (tenant_id, principal_id, operation, idempotency_key, payload_sha256,
            response_code, response_body, state, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'COMPLETED', $8)
         ON CONFLICT (tenant_id, principal_id, operation, idempotency_key) DO UPDATE SET
           payload_sha256 = EXCLUDED.payload_sha256,
           response_code = EXCLUDED.response_code,
           response_body = EXCLUDED.response_body,
           state = 'COMPLETED',
           expires_at = EXCLUDED.expires_at
         WHERE idempotency_keys.expires_at <= now()
            OR idempotency_keys.payload_sha256 = EXCLUDED.payload_sha256
         RETURNING id`,
        [
          scoped.tenantId,
          key.principalId,
          key.operation,
          key.key,
          key.payloadSha256,
          response.status,
          response.body === undefined ? null : JSON.stringify(response.body),
          expiresAt,
        ],
      );
      if (rows[0] !== undefined) {
        return;
      }
      // The upsert was skipped, which means a live row holds a different
      // payload hash. Confirm and report the conflict.
      const existing = await scoped.client.query<{ payload_sha256: string }>(
        `SELECT payload_sha256 FROM public.idempotency_keys
         WHERE tenant_id = $1 AND principal_id = $2 AND operation = $3 AND idempotency_key = $4`,
        [scoped.tenantId, key.principalId, key.operation, key.key],
      );
      const row = existing.rows[0];
      if (row !== undefined && row.payload_sha256 !== key.payloadSha256) {
        throw new DomainError(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with a different payload',
        );
      }
    },
  };
}
