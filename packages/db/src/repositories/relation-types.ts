import type { RelationTypeReader } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

// Relation type id to key lookup (v12.1). Tenant RLS scopes the read; the
// list is small so callers map it in memory.
export function createRelationTypeReader(): RelationTypeReader {
  return {
    async list(tx) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ id: string; key: string }>(
        'SELECT id, key FROM public.relation_types ORDER BY key, id',
      );
      return rows;
    },
  };
}
