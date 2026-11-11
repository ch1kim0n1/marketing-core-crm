import { DomainError } from '@bc/contracts';
import type {
  AiSettings,
  CustomField,
  CustomFieldEditor,
  CustomFieldKind,
  WorkspaceAiSettingsRepository,
} from '@bc/contracts';

import { createSchemaValidator } from '../schema.ts';
import { appendAudit, asScopedTx, lockTypeKey } from '../tx.ts';
import {
  ALLOWED_TYPE_KEYS,
  isRecord,
  latestPublishedTypeByKey,
  publishNextTypeVersion,
} from './custom-fields.ts';

// M11a AI settings and custom field edit (CONTRACTS sections 6 and 7). The AI
// switch lives on the same workspace_settings row as the model key; a missing
// row means AI on and no consent recorded.

interface AiRow {
  ai_enabled: boolean;
  model_terms_accepted_at: Date | string | null;
}

function toAiSettings(row: AiRow | undefined): AiSettings {
  const terms = row?.model_terms_accepted_at ?? null;
  return {
    ai_enabled: row?.ai_enabled ?? true,
    terms_accepted_at:
      terms === null
        ? null
        : terms instanceof Date
          ? terms.toISOString()
          : new Date(terms).toISOString(),
  };
}

const CUSTOM_FIELD_KINDS: ReadonlySet<string> = new Set([
  'text',
  'number',
  'date',
  'boolean',
  'select',
]);

export function createWorkspaceAiSettingsRepository(): WorkspaceAiSettingsRepository {
  return {
    async getAi(tx): Promise<AiSettings> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<AiRow>(
        `SELECT ai_enabled, model_terms_accepted_at
         FROM public.workspace_settings
         WHERE tenant_id = $1`,
        [scoped.tenantId],
      );
      return toAiSettings(rows[0]);
    },

    async setAiEnabled(tx, enabled): Promise<AiSettings> {
      const scoped = asScopedTx(tx);
      const { rows: before } = await scoped.client.query<AiRow>(
        `SELECT ai_enabled, model_terms_accepted_at
         FROM public.workspace_settings
         WHERE tenant_id = $1`,
        [scoped.tenantId],
      );
      const previous = toAiSettings(before[0]);
      const { rows } = await scoped.client.query<AiRow>(
        `INSERT INTO public.workspace_settings (tenant_id, ai_enabled)
         VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE
           SET ai_enabled = EXCLUDED.ai_enabled, updated_at = now()
         RETURNING ai_enabled, model_terms_accepted_at`,
        [scoped.tenantId, enabled],
      );
      const settings = toAiSettings(rows[0]);
      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'workspace_settings',
        targetId: scoped.tenantId,
        before: { ai_enabled: previous.ai_enabled },
        after: { ai_enabled: settings.ai_enabled },
      });
      return settings;
    },
  };
}

// The editor changes label and archived only; the property name and kind are
// fixed at creation. Both edits publish the next type version through the same
// path add() uses, so stored values, history and object type ids behave the
// same way.
export function createCustomFieldEditor(): CustomFieldEditor {
  const validator = createSchemaValidator();
  return {
    async update(tx, typeKey, property, patch): Promise<CustomField> {
      const scoped = asScopedTx(tx);
      if (!ALLOWED_TYPE_KEYS.has(typeKey)) {
        throw new DomainError('VALIDATION_ERROR', 'Unknown object type');
      }
      if (patch.label === undefined && patch.archived === undefined) {
        throw new DomainError('VALIDATION_ERROR', 'Provide a label or archived flag to update');
      }
      if (
        patch.label !== undefined &&
        (typeof patch.label !== 'string' || patch.label.length < 1 || patch.label.length > 60)
      ) {
        throw new DomainError('VALIDATION_ERROR', 'A custom field label must be 1 to 60 characters');
      }
      const propertyName = property.startsWith('cf_') ? property : `cf_${property}`;

      // Same lock object creates and add() take, so a create cannot slip
      // between the resolve and the repoint below.
      await lockTypeKey(scoped.client, scoped.tenantId, typeKey);
      const latest = await latestPublishedTypeByKey(scoped.client, typeKey, true);
      if (latest === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      const properties = isRecord(latest.schema_json.properties)
        ? latest.schema_json.properties
        : {};
      const current = properties[propertyName];
      if (!isRecord(current) || current['x-bc-custom'] !== true) {
        throw new DomainError('NOT_FOUND', 'Custom field not found');
      }
      const kind = current['x-bc-kind'];
      if (typeof kind !== 'string' || !CUSTOM_FIELD_KINDS.has(kind)) {
        throw new DomainError('NOT_FOUND', 'Custom field not found');
      }

      const nextProperty: Record<string, unknown> = { ...current };
      if (patch.label !== undefined) nextProperty['title'] = patch.label;
      nextProperty['x-bc-archived'] = patch.archived ?? current['x-bc-archived'] === true;
      const nextSchema: Record<string, unknown> = {
        ...latest.schema_json,
        properties: { ...properties, [propertyName]: nextProperty },
      };
      validator.assertSchemaCompiles(nextSchema);
      await publishNextTypeVersion(scoped, typeKey, nextSchema);

      const options = current.enum;
      const field: CustomField = {
        property: propertyName,
        label: typeof nextProperty['title'] === 'string' ? nextProperty['title'] : propertyName,
        kind: kind as CustomFieldKind,
        archived: nextProperty['x-bc-archived'] === true,
      };
      if (Array.isArray(options)) {
        field.options = options.filter((option): option is string => typeof option === 'string');
      }
      return field;
    },
  };
}
