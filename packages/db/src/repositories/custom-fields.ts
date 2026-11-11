import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type {
  CustomField,
  CustomFieldKind,
  CustomFieldRepository,
  ObjectType,
} from '@bc/contracts';

import type { SchemaValidator } from '../schema.ts';
import {
  appendAudit,
  appendOutbox,
  asScopedTx,
  lockTypeKey,
  pgErrorCode,
  type ScopedTenantTx,
} from '../tx.ts';

// Custom fields (M10 contract section 4). A custom field is one optional JSON
// schema property named cf_<key> on the latest published version of a CRM type.
// Adding one publishes the next version of the type and repoints every object
// of that key, so records keep their data and object version.

export const ALLOWED_TYPE_KEYS: ReadonlySet<string> = new Set([
  'contact',
  'company',
  'deal',
  'lead',
  'campaign',
]);
const MAX_CUSTOM_FIELDS = 30;
const PROPERTY_PATTERN = /^cf_[a-z][a-z0-9_]{0,39}$/;
const CUSTOM_FIELD_KINDS: ReadonlySet<string> = new Set([
  'text',
  'number',
  'date',
  'boolean',
  'select',
]);

export interface ObjectTypeVersionRow {
  id: string;
  key: string;
  version: number;
  schema_json: Record<string, unknown>;
  status: string;
}

type TypeRow = ObjectTypeVersionRow;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function latestPublishedTypeByKey(
  client: PoolClient,
  key: string,
  forUpdate = false,
): Promise<ObjectTypeVersionRow | null> {
  const { rows } = await client.query<TypeRow>(
    `SELECT id, key, version, schema_json, status
     FROM public.object_types
     WHERE key = $1 AND status = 'published'
     ORDER BY version DESC
     LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [key],
  );
  return rows[0] ?? null;
}

function toObjectType(row: TypeRow): ObjectType {
  return {
    id: row.id,
    key: row.key,
    version: row.version,
    schema_json: row.schema_json,
    status: row.status as ObjectType['status'],
  };
}

// Reads the custom properties of a schema in property order. Only entries that
// carry the full custom marker triple are reported.
function customFieldsOf(schema: Record<string, unknown>): CustomField[] {
  const properties = schema.properties;
  if (!isRecord(properties)) return [];
  const fields: CustomField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    if (!isRecord(raw) || raw['x-bc-custom'] !== true) continue;
    const kind = raw['x-bc-kind'];
    if (typeof kind !== 'string' || !CUSTOM_FIELD_KINDS.has(kind)) continue;
    const options = raw.enum;
    const field: CustomField = {
      property: name,
      label: typeof raw.title === 'string' ? raw.title : name,
      kind: kind as CustomFieldKind,
      archived: raw['x-bc-archived'] === true,
    };
    if (Array.isArray(options)) {
      field.options = options.filter((option): option is string => typeof option === 'string');
    }
    fields.push(field);
  }
  return fields;
}

function validateField(field: CustomField): void {
  if (!PROPERTY_PATTERN.test(field.property)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'A custom field name must look like cf_<key> with lowercase letters, digits and underscores',
    );
  }
  if (typeof field.label !== 'string' || field.label.length < 1 || field.label.length > 60) {
    throw new DomainError('VALIDATION_ERROR', 'A custom field label must be 1 to 60 characters');
  }
  if (!CUSTOM_FIELD_KINDS.has(field.kind)) {
    throw new DomainError('VALIDATION_ERROR', 'A custom field kind must be text, number, date, boolean or select');
  }
  if (field.kind === 'select') {
    const options = field.options;
    const valid =
      Array.isArray(options) &&
      options.length >= 1 &&
      options.length <= 50 &&
      options.every(
        (option) => typeof option === 'string' && option.length >= 1 && option.length <= 64,
      ) &&
      new Set(options).size === options.length;
    if (!valid) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'A select field needs 1 to 50 unique options of 1 to 64 characters',
      );
    }
  } else if (field.options !== undefined) {
    throw new DomainError('VALIDATION_ERROR', 'Only select fields take options');
  }
}

function propertySchemaFor(field: CustomField): Record<string, unknown> {
  let base: Record<string, unknown>;
  switch (field.kind) {
    case 'text':
      base = { type: 'string', maxLength: 2000 };
      break;
    case 'number':
      base = { type: 'number' };
      break;
    case 'date':
      base = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
      break;
    case 'boolean':
      base = { type: 'boolean' };
      break;
    case 'select':
      base = { type: 'string', enum: [...(field.options ?? [])] };
      break;
  }
  return {
    ...base,
    title: field.label,
    'x-bc-custom': true,
    'x-bc-kind': field.kind,
    'x-bc-archived': field.archived === true,
  };
}

// Publishes nextSchema as the next version of typeKey, repoints every object
// of that key and writes the publish audit and outbox rows. Shared by add()
// and the M11 custom field editor. The caller holds lockTypeKey and has
// already read the latest published row FOR UPDATE.
export async function publishNextTypeVersion(
  scoped: ScopedTenantTx,
  typeKey: string,
  nextSchema: Record<string, unknown>,
): Promise<ObjectTypeVersionRow> {
  let created: ObjectTypeVersionRow | null = null;
  for (let attempt = 0; attempt < 3 && created === null; attempt += 1) {
    try {
      const { rows } = await scoped.client.query<ObjectTypeVersionRow>(
        `INSERT INTO public.object_types (tenant_id, key, version, schema_json, status)
         VALUES (
           $1, $2,
           COALESCE((SELECT MAX(version) FROM public.object_types
                     WHERE tenant_id = $1 AND key = $2), 0) + 1,
           $3::jsonb, 'published'
         )
         RETURNING id, key, version, schema_json, status`,
        [scoped.tenantId, typeKey, JSON.stringify(nextSchema)],
      );
      created = rows[0] ?? null;
    } catch (error) {
      if (pgErrorCode(error) !== '23505' || attempt === 2) throw error;
    }
  }
  if (created === null) {
    throw new DomainError('VALIDATION_ERROR', 'Could not allocate an object type version');
  }

  // Every object of this key moves to the new version; data and object
  // version stay unchanged. Archived objects move too so a restore lands
  // on the latest schema.
  await scoped.client.query(
    `UPDATE public.objects o
     SET type_id = $2
     WHERE o.type_id IN (
       SELECT t.id FROM public.object_types t WHERE t.key = $1
     )`,
    [typeKey, created.id],
  );

  const objectType = toObjectType(created);
  await appendAudit(scoped, {
    capability: 'schema:write',
    targetType: 'object_type',
    targetId: objectType.id,
    after: objectType,
  });
  await appendOutbox(scoped, 'object_type.published', {
    object_type_id: objectType.id,
    key: objectType.key,
    version: objectType.version,
  });
  return created;
}

export function createCustomFieldRepository(validator: SchemaValidator): CustomFieldRepository {
  return {
    async list(tx, typeKey): Promise<CustomField[]> {
      const scoped = asScopedTx(tx);
      const latest = await latestPublishedTypeByKey(scoped.client, typeKey);
      if (latest === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      return customFieldsOf(latest.schema_json);
    },

    async add(tx, typeKey, field): Promise<ObjectType> {
      const scoped = asScopedTx(tx);
      if (!ALLOWED_TYPE_KEYS.has(typeKey)) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Custom fields can only be added to contact, company, deal, lead or campaign',
        );
      }
      validateField(field);
      // Same lock object creates take, so a create cannot slip between the
      // resolve and the repoint below.
      await lockTypeKey(scoped.client, scoped.tenantId, typeKey);

      const latest = await latestPublishedTypeByKey(scoped.client, typeKey, true);
      if (latest === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      const properties = isRecord(latest.schema_json.properties)
        ? latest.schema_json.properties
        : {};
      if (Object.prototype.hasOwnProperty.call(properties, field.property)) {
        throw new DomainError('VALIDATION_ERROR', 'This custom field already exists');
      }
      if (customFieldsOf(latest.schema_json).length >= MAX_CUSTOM_FIELDS) {
        throw new DomainError('VALIDATION_ERROR', 'A type can have at most 30 custom fields');
      }
      const nextSchema: Record<string, unknown> = {
        ...latest.schema_json,
        properties: { ...properties, [field.property]: propertySchemaFor(field) },
      };
      validator.assertSchemaCompiles(nextSchema);
      const created = await publishNextTypeVersion(scoped, typeKey, nextSchema);
      return toObjectType(created);
    },
  };
}
