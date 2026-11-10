import type { WorkspaceModelSettings, WorkspaceSettingsRepository } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

// Workspace settings (M10 contract section 7). One row per tenant holds the
// BYOK model key, sealed by @bc/domain sealSecret; this repository only ever
// reads or writes the sealed form plus last4.

interface SettingsRow {
  model_provider: 'openai' | null;
  model_name: string | null;
  model_key_sealed: string | null;
  model_key_last4: string | null;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toSettings(row: SettingsRow): WorkspaceModelSettings {
  return {
    provider: 'openai',
    model: row.model_name,
    last4: row.model_key_last4 ?? '',
    updated_at: iso(row.updated_at),
  };
}

export function createWorkspaceSettingsRepository(): WorkspaceSettingsRepository {
  return {
    async getModel(tx) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<SettingsRow>(
        `SELECT model_provider, model_name, model_key_sealed, model_key_last4, updated_at
         FROM public.workspace_settings
         WHERE tenant_id = $1`,
        [scoped.tenantId],
      );
      const row = rows[0];
      if (row === undefined || row.model_key_sealed === null || row.model_provider === null) {
        return null;
      }
      return { ...toSettings(row), key_sealed: row.model_key_sealed };
    },

    async setModel(tx, input): Promise<WorkspaceModelSettings> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<SettingsRow>(
        `INSERT INTO public.workspace_settings
           (tenant_id, model_provider, model_name, model_key_sealed, model_key_last4, updated_by)
         VALUES ($1, 'openai', $2, $3, $4, $5)
         ON CONFLICT (tenant_id) DO UPDATE
           SET model_provider = 'openai',
               model_name = EXCLUDED.model_name,
               model_key_sealed = EXCLUDED.model_key_sealed,
               model_key_last4 = EXCLUDED.model_key_last4,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()
         RETURNING model_provider, model_name, model_key_sealed, model_key_last4, updated_at`,
        [
          scoped.tenantId,
          input.model,
          input.key_sealed,
          input.last4,
          scoped.principalId,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Workspace settings upsert returned no row');
      return toSettings(row);
    },

    async clearModel(tx): Promise<void> {
      const scoped = asScopedTx(tx);
      await scoped.client.query('DELETE FROM public.workspace_settings WHERE tenant_id = $1', [
        scoped.tenantId,
      ]);
    },
  };
}
