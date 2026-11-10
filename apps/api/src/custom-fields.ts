import type { FastifyInstance } from 'fastify';

import { DomainError, type CustomFieldKind } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import type { ApiCustomField, ApiCustomFieldCreated } from './types.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// GET and POST /v1/custom-fields (contract v12 section 4). Listing needs
// object:read; adding a field publishes a new version of the object type and
// needs schema:write plus an Idempotency-Key.

const CUSTOM_FIELD_TYPES = ['contact', 'company', 'deal', 'lead', 'campaign'] as const;
const CUSTOM_FIELD_KINDS: readonly CustomFieldKind[] = ['text', 'number', 'date', 'boolean', 'select'];
const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const OPTION_MAX = 64;

export interface CustomFieldCreateInput {
  readonly type: string;
  readonly key: string;
  readonly label: string;
  readonly kind: CustomFieldKind;
  readonly options?: string[];
}

function isCustomFieldType(value: unknown): value is (typeof CUSTOM_FIELD_TYPES)[number] {
  return typeof value === 'string' && (CUSTOM_FIELD_TYPES as readonly string[]).includes(value);
}

function parseOptions(value: unknown, errors: ErrorDetail[]): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    errors.push({ path: 'options', reason: 'invalid' });
    return undefined;
  }
  if (new Set(value).size !== value.length) {
    errors.push({ path: 'options', reason: 'invalid' });
    return undefined;
  }
  const options: string[] = [];
  for (const option of value) {
    if (
      typeof option !== 'string' ||
      option.length < 1 ||
      option.length > OPTION_MAX
    ) {
      errors.push({ path: 'options', reason: 'invalid' });
      return undefined;
    }
    options.push(option);
  }
  return options;
}

export function parseCustomFieldCreate(body: unknown): CustomFieldCreateInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'type' && key !== 'key' && key !== 'label' && key !== 'kind' && key !== 'options') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const type = isCustomFieldType(body.type) ? body.type : undefined;
  if (type === undefined) {
    errors.push({ path: 'type', reason: body.type === undefined ? 'required' : 'invalid' });
  }
  const key = typeof body.key === 'string' && KEY_PATTERN.test(body.key) ? body.key : undefined;
  if (key === undefined) {
    errors.push({ path: 'key', reason: body.key === undefined ? 'required' : 'invalid' });
  }
  const label =
    typeof body.label === 'string' && body.label.length >= 1 && body.label.length <= 60
      ? body.label
      : undefined;
  if (label === undefined) {
    errors.push({ path: 'label', reason: body.label === undefined ? 'required' : 'invalid' });
  }
  const kind =
    typeof body.kind === 'string' && CUSTOM_FIELD_KINDS.includes(body.kind as CustomFieldKind)
      ? (body.kind as CustomFieldKind)
      : undefined;
  if (kind === undefined) {
    errors.push({ path: 'kind', reason: body.kind === undefined ? 'required' : 'invalid' });
  }
  let options: string[] | undefined;
  if (kind === 'select') {
    options = parseOptions(body.options, errors);
    if (options === undefined && !errors.some((e) => e.path === 'options')) {
      errors.push({ path: 'options', reason: 'required' });
    }
  } else if ('options' in body && body.options !== undefined) {
    errors.push({ path: 'options', reason: 'invalid' });
  }
  if (errors.length > 0 || type === undefined || key === undefined || label === undefined || kind === undefined) {
    validationFailed(errors);
  }
  return {
    type,
    key,
    label,
    kind,
    ...(options !== undefined ? { options } : {}),
  };
}

function toApiCustomField(field: {
  property: string;
  label: string;
  kind: CustomFieldKind;
  options?: string[];
}): ApiCustomField {
  return {
    property: field.property,
    label: field.label,
    kind: field.kind,
    ...(field.options !== undefined ? { options: [...field.options] } : {}),
  };
}

export function registerCustomFieldRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.customFields;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Custom fields are unavailable');
  };

  app.get('/custom-fields', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    const query = (request.query as Record<string, unknown> | undefined) ?? {};
    const type = query.type;
    if (!isCustomFieldType(type)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid type', [
        { path: 'type', reason: type === undefined ? 'required' : 'invalid' },
      ]);
    }
    const fields = await runRead(deps, ctx, 'object:read', 'object_type', (tx) =>
      store.list(tx, type),
    );
    return reply.send(successEnvelope(fields.map(toApiCustomField), ctx.requestId));
  });

  app.post('/custom-fields', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseCustomFieldCreate(request.body);
    if (store === undefined) return unavailable();
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createCustomField',
      'schema:write',
      'object_type',
      async (tx, writeCtx) => {
        const created = await store.add(tx, input.type, {
          property: `cf_${input.key}`,
          label: input.label,
          kind: input.kind,
          ...(input.options !== undefined ? { options: input.options } : {}),
        });
        const body: ApiCustomFieldCreated = {
          field: toApiCustomField({
            property: `cf_${input.key}`,
            label: input.label,
            kind: input.kind,
            ...(input.options !== undefined ? { options: input.options } : {}),
          }),
          type_id: created.id,
          type_version: created.version,
        };
        return { status: 201, body: successEnvelope(body, writeCtx.requestId) };
      },
    );
    return reply.status(result.status).send(result.body);
  });
}
