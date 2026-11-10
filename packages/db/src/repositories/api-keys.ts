import type { Pool } from 'pg';

import { DomainError } from '@bc/contracts';
import type { ApiKeyDirectory, ApiKeyRecord, ApiKeyRepository } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

// Customer API keys (M10 contract section 5). The secret is never stored:
// callers pass key_id (16 hex) and the sha256 of the secret. The private
// auth_private.api_key_directory copy is maintained by the 0007 trigger.

const MAX_UNREVOKED_KEYS = 10;
const KEY_ID_PATTERN = /^[a-f0-9]{16}$/;
const SECRET_SHA256_PATTERN = /^[a-f0-9]{64}$/;

interface ApiKeyRow {
  id: string;
  key_id: string;
  name: string;
  scope: 'read' | 'write';
  principal_id: string;
  created_at: Date | string;
  last_used_at: Date | string | null;
  revoked_at: Date | string | null;
}

const API_KEY_COLUMNS =
  'id, key_id, name, scope, principal_id, created_at, last_used_at, revoked_at';

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    prefix: `bck_${row.key_id}`,
    scope: row.scope,
    created_by: row.principal_id,
    created_at: iso(row.created_at),
    last_used_at: row.last_used_at === null ? null : iso(row.last_used_at),
    revoked_at: row.revoked_at === null ? null : iso(row.revoked_at),
  };
}

export function createApiKeyRepository(): ApiKeyRepository {
  return {
    async list(tx): Promise<ApiKeyRecord[]> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ApiKeyRow>(
        `SELECT ${API_KEY_COLUMNS} FROM public.api_keys
         ORDER BY created_at DESC, id DESC`,
      );
      return rows.map(toRecord);
    },

    async create(tx, input): Promise<ApiKeyRecord> {
      const scoped = asScopedTx(tx);
      if (typeof input.name !== 'string' || input.name.length < 1 || input.name.length > 80) {
        throw new DomainError('VALIDATION_ERROR', 'An API key name must be 1 to 80 characters');
      }
      if (input.scope !== 'read' && input.scope !== 'write') {
        throw new DomainError('VALIDATION_ERROR', 'API key scope must be read or write');
      }
      if (!KEY_ID_PATTERN.test(input.key_id)) {
        throw new DomainError('VALIDATION_ERROR', 'API key id must be 16 lowercase hex characters');
      }
      if (!SECRET_SHA256_PATTERN.test(input.secret_sha256)) {
        throw new DomainError('VALIDATION_ERROR', 'API key secret hash must be 64 lowercase hex characters');
      }
      const { rows: countRows } = await scoped.client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM public.api_keys WHERE revoked_at IS NULL',
      );
      if (Number(countRows[0]?.n ?? 0) >= MAX_UNREVOKED_KEYS) {
        throw new DomainError('VALIDATION_ERROR', 'At most 10 active API keys can exist');
      }
      const { rows } = await scoped.client.query<ApiKeyRow>(
        `INSERT INTO public.api_keys
           (tenant_id, principal_id, key_id, secret_sha256, name, scope)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${API_KEY_COLUMNS}`,
        [
          scoped.tenantId,
          scoped.principalId,
          input.key_id,
          input.secret_sha256,
          input.name,
          input.scope,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('API key insert returned no row');
      return toRecord(row);
    },

    async revoke(tx, id): Promise<ApiKeyRecord> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ApiKeyRow>(
        `UPDATE public.api_keys SET revoked_at = now()
         WHERE id = $1 AND revoked_at IS NULL
         RETURNING ${API_KEY_COLUMNS}`,
        [id],
      );
      const revoked = rows[0];
      if (revoked !== undefined) return toRecord(revoked);
      // Idempotent: an already revoked key returns its current state; a key
      // that never existed in this tenant is NOT_FOUND (RLS hides other tenants).
      const { rows: existing } = await scoped.client.query<ApiKeyRow>(
        `SELECT ${API_KEY_COLUMNS} FROM public.api_keys WHERE id = $1`,
        [id],
      );
      const row = existing[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'API key not found');
      }
      return toRecord(row);
    },

    async touch(tx, keyId): Promise<void> {
      const scoped = asScopedTx(tx);
      // At most one write per key per minute keeps last_used_at cheap on the
      // auth hot path; the UPDATE itself is the rate limiter.
      await scoped.client.query(
        `UPDATE public.api_keys SET last_used_at = now()
         WHERE key_id = $1
           AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')`,
        [keyId],
      );
    },
  };
}

interface DirectoryRow {
  tenant_id: string;
  principal_id: string;
  secret_sha256: string;
  scope: 'read' | 'write';
  revoked_at: Date | string | null;
}

// Cross-tenant key lookup for the API auth path (contract section 5). The pool
// must connect as bc_resolver, the only role that can read
// auth_private.api_key_directory; bc_runtime is denied by grant.
export function createApiKeyDirectory(pool: Pool): ApiKeyDirectory {
  return {
    async find(keyId) {
      const { rows } = await pool.query<DirectoryRow>(
        `SELECT tenant_id, principal_id, secret_sha256, scope, revoked_at
         FROM auth_private.api_key_directory
         WHERE key_id = $1
         LIMIT 1`,
        [keyId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        tenant_id: row.tenant_id,
        principal_id: row.principal_id,
        secret_sha256: row.secret_sha256,
        scope: row.scope,
        revoked_at: row.revoked_at === null ? null : iso(row.revoked_at),
      };
    },
  };
}
