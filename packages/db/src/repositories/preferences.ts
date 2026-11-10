import type { PoolClient } from 'pg';

import type { Preferences, PreferencesPatch, PreferencesRepository, TenantTx } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

interface Row {
  tour_seen_at: Date | string | null;
  theme: Preferences['theme'];
  text_size: Preferences['text_size'];
}

const EMPTY: Preferences = { tour_seen_at: null, theme: null, text_size: null };

function toPreferences(row: Row | undefined): Preferences {
  if (row === undefined) return { ...EMPTY };
  return {
    tour_seen_at:
      row.tour_seen_at === null
        ? null
        : row.tour_seen_at instanceof Date
          ? row.tour_seen_at.toISOString()
          : new Date(row.tour_seen_at).toISOString(),
    theme: row.theme,
    text_size: row.text_size,
  };
}

// Own-row preferences. RLS scopes to the tenant; the principal id comes from the verified
// request context, never from the body. Missing row reads as all-null.
export function createPreferencesRepository(): PreferencesRepository {
  return {
    async get(tx: TenantTx, principalId: string): Promise<Preferences> {
      const scoped = asScopedTx(tx);
      const client: PoolClient = scoped.client;
      const { rows } = await client.query<Row>(
        `SELECT tour_seen_at, theme, text_size FROM public.principal_preferences
         WHERE tenant_id = $1 AND principal_id = $2`,
        [scoped.tenantId, principalId],
      );
      return toPreferences(rows[0]);
    },
    async update(tx: TenantTx, principalId: string, patch: PreferencesPatch): Promise<Preferences> {
      const scoped = asScopedTx(tx);
      const client: PoolClient = scoped.client;
      const current = await this.get(tx, principalId);
      const next: Preferences = {
        tour_seen_at:
          patch.tour_seen === undefined
            ? current.tour_seen_at
            : patch.tour_seen
              ? (current.tour_seen_at ?? new Date().toISOString())
              : null,
        theme: patch.theme === undefined ? current.theme : patch.theme,
        text_size: patch.text_size === undefined ? current.text_size : patch.text_size,
      };
      const { rows } = await client.query<Row>(
        `INSERT INTO public.principal_preferences (tenant_id, principal_id, tour_seen_at, theme, text_size)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, principal_id) DO UPDATE
           SET tour_seen_at = EXCLUDED.tour_seen_at, theme = EXCLUDED.theme,
               text_size = EXCLUDED.text_size, updated_at = now()
         RETURNING tour_seen_at, theme, text_size`,
        [scoped.tenantId, principalId, next.tour_seen_at, next.theme, next.text_size],
      );
      return toPreferences(rows[0]);
    },
  };
}
