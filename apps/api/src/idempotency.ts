import { createHash } from 'node:crypto';

import { stableStringify } from '@bc/domain';
import type { IdempotencyKey, StoredResponse, TenantTx, Uuid } from '@bc/contracts';

export { stableStringify };

export function payloadSha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

export function buildIdempotencyKey(input: {
  principalId: Uuid;
  operation: string;
  key: string;
  payload: unknown;
}): IdempotencyKey {
  return {
    principalId: input.principalId,
    operation: input.operation,
    key: input.key,
    payloadSha256: payloadSha256(input.payload),
  };
}

export type { StoredResponse, TenantTx };
