import { DomainError, type FilterAst, type FilterClause } from '@bc/contracts';

import { isUuid } from './tenancy.ts';
import type { ErrorDetail } from './envelope.ts';

export function validationFailed(details: readonly ErrorDetail[]): never {
  throw new DomainError('VALIDATION_ERROR', 'Request validation failed', [...details]);
}

function invalid(details: readonly ErrorDetail[]): never {
  return validationFailed(details);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBody(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  return body;
}

function unexpectedKeys(body: Record<string, unknown>, allowed: readonly string[]): ErrorDetail[] {
  return Object.keys(body)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ path: key, reason: 'unexpected_field' }));
}

function requireString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requireObject(body: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = body[key];
  return isPlainObject(value) ? value : undefined;
}

function requireInteger(body: Record<string, unknown>, key: string, minimum?: number): number | undefined {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (minimum !== undefined && value < minimum) return undefined;
  return value;
}

function optionalObjectArray(
  body: Record<string, unknown>,
  key: string,
): Record<string, unknown>[] | undefined | null {
  if (!(key in body) || body[key] === undefined) return undefined;
  const value = body[key];
  if (!Array.isArray(value) || !value.every(isPlainObject)) return null;
  return value as Record<string, unknown>[];
}

export interface ObjectTypeCreateInput {
  readonly key: string;
  readonly schema_json: Record<string, unknown>;
}

export function parseObjectTypeCreate(body: unknown): ObjectTypeCreateInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['key', 'schema_json', 'fields', 'relations']);
  const key = requireString(b, 'key');
  if (key === undefined) errors.push({ path: 'key', reason: 'required' });
  const schemaJson = requireObject(b, 'schema_json');
  if (schemaJson === undefined) errors.push({ path: 'schema_json', reason: 'required' });
  for (const listKey of ['fields', 'relations'] as const) {
    if (optionalObjectArray(b, listKey) === null) {
      errors.push({ path: listKey, reason: 'must be an array of objects' });
    }
  }
  if (errors.length > 0 || key === undefined || schemaJson === undefined) invalid(errors);
  return { key, schema_json: schemaJson };
}

export interface ExpectedVersionInput {
  readonly expected_version: number;
}

export function parseExpectedVersion(body: unknown, minimum?: number): ExpectedVersionInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['expected_version']);
  const expectedVersion = requireInteger(b, 'expected_version', minimum);
  if (expectedVersion === undefined) errors.push({ path: 'expected_version', reason: 'required' });
  if (errors.length > 0 || expectedVersion === undefined) invalid(errors);
  return { expected_version: expectedVersion };
}

export interface ObjectCreateInput {
  readonly type_id: string;
  readonly data: Record<string, unknown>;
  readonly source_ref?: Record<string, unknown>;
}

export function parseObjectCreate(body: unknown): ObjectCreateInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['type_id', 'data', 'source_ref']);
  const typeId = b.type_id;
  if (!isUuid(typeId)) errors.push({ path: 'type_id', reason: 'required' });
  const data = requireObject(b, 'data');
  if (data === undefined) errors.push({ path: 'data', reason: 'required' });
  let sourceRef: Record<string, unknown> | undefined;
  if ('source_ref' in b && b.source_ref !== undefined) {
    const parsed = requireObject(b, 'source_ref');
    if (parsed === undefined) errors.push({ path: 'source_ref', reason: 'must be an object' });
    else sourceRef = parsed;
  }
  if (errors.length > 0 || !isUuid(typeId) || data === undefined) invalid(errors);
  return { type_id: typeId, data, ...(sourceRef !== undefined ? { source_ref: sourceRef } : {}) };
}

export interface ObjectPatchInput {
  readonly expected_version: number;
  readonly patch: Record<string, unknown>;
}

export function parseObjectPatch(body: unknown): ObjectPatchInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['expected_version', 'patch']);
  const expectedVersion = requireInteger(b, 'expected_version', 1);
  if (expectedVersion === undefined) errors.push({ path: 'expected_version', reason: 'required' });
  const patch = requireObject(b, 'patch');
  if (patch === undefined) errors.push({ path: 'patch', reason: 'required' });
  if (errors.length > 0 || expectedVersion === undefined || patch === undefined) invalid(errors);
  return { expected_version: expectedVersion, patch };
}

export interface RelationCreateInput {
  readonly relation_type_id: string;
  readonly source_id: string;
  readonly target_id: string;
}

export function parseRelationCreate(body: unknown): RelationCreateInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['relation_type_id', 'source_id', 'target_id']);
  const fields: Array<keyof RelationCreateInput> = ['relation_type_id', 'source_id', 'target_id'];
  const values: Partial<Record<keyof RelationCreateInput, string>> = {};
  for (const field of fields) {
    const value = b[field];
    if (!isUuid(value)) {
      errors.push({ path: field, reason: 'required' });
    } else {
      values[field] = value;
    }
  }
  if (errors.length > 0) invalid(errors);
  return {
    relation_type_id: values.relation_type_id as string,
    source_id: values.source_id as string,
    target_id: values.target_id as string,
  };
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export interface ImportCreateInput {
  readonly filename: string;
  readonly size_bytes: number;
  readonly sha256: string;
}

export function parseImportCreate(body: unknown): ImportCreateInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['filename', 'size_bytes', 'sha256']);
  const filename = requireString(b, 'filename');
  if (filename === undefined || filename.length > 1024) {
    errors.push({ path: 'filename', reason: 'required' });
  }
  const sizeBytes = requireInteger(b, 'size_bytes', 1);
  if (sizeBytes === undefined) errors.push({ path: 'size_bytes', reason: 'required' });
  const sha256 = b.sha256;
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    errors.push({ path: 'sha256', reason: 'invalid' });
  }
  if (errors.length > 0 || filename === undefined || sizeBytes === undefined) invalid(errors);
  return { filename, size_bytes: sizeBytes, sha256: sha256 as string };
}

export interface ChecksumInput {
  readonly sha256: string;
}

export function parseChecksumRequest(body: unknown): ChecksumInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['sha256']);
  const sha256 = b.sha256;
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    errors.push({ path: 'sha256', reason: 'invalid' });
  }
  if (errors.length > 0) invalid(errors);
  return { sha256: sha256 as string };
}

export interface RevisionPreconditionInput {
  readonly expected_revision: number;
}

export function parseRevisionPrecondition(body: unknown): RevisionPreconditionInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['expected_revision']);
  const expectedRevision = requireInteger(b, 'expected_revision', 0);
  if (expectedRevision === undefined) {
    errors.push({ path: 'expected_revision', reason: 'required' });
  }
  if (errors.length > 0 || expectedRevision === undefined) invalid(errors);
  return { expected_revision: expectedRevision };
}

export interface MappingRevisionCreateInput {
  readonly mapping_ir: Record<string, unknown>;
  readonly expected_revision: number;
}

export function parseMappingRevisionCreate(body: unknown): MappingRevisionCreateInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['mapping_ir', 'expected_revision']);
  const mappingIr = requireObject(b, 'mapping_ir');
  if (mappingIr === undefined) errors.push({ path: 'mapping_ir', reason: 'required' });
  const expectedRevision = requireInteger(b, 'expected_revision', 0);
  if (expectedRevision === undefined) {
    errors.push({ path: 'expected_revision', reason: 'required' });
  }
  if (errors.length > 0 || mappingIr === undefined || expectedRevision === undefined) invalid(errors);
  return { mapping_ir: mappingIr, expected_revision: expectedRevision };
}

export interface ValidateImportInput {
  readonly expected_revision: number;
  readonly acknowledge_warnings?: string[];
}

const ACK_WARNINGS = new Set(['ENCODING_NOT_UTF8']);

export function parseValidateImport(body: unknown): ValidateImportInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['expected_revision', 'acknowledge_warnings']);
  const expectedRevision = requireInteger(b, 'expected_revision', 0);
  if (expectedRevision === undefined) {
    errors.push({ path: 'expected_revision', reason: 'required' });
  }
  let acknowledgeWarnings: string[] | undefined;
  if ('acknowledge_warnings' in b && b.acknowledge_warnings !== undefined) {
    const raw = b.acknowledge_warnings;
    if (
      !Array.isArray(raw) ||
      raw.length > 10 ||
      new Set(raw).size !== raw.length ||
      !raw.every((item) => typeof item === 'string' && ACK_WARNINGS.has(item))
    ) {
      errors.push({ path: 'acknowledge_warnings', reason: 'invalid' });
    } else {
      acknowledgeWarnings = raw as string[];
    }
  }
  if (errors.length > 0 || expectedRevision === undefined) invalid(errors);
  return {
    expected_revision: expectedRevision,
    ...(acknowledgeWarnings !== undefined ? { acknowledge_warnings: acknowledgeWarnings } : {}),
  };
}

export interface ApproveImportInput {
  readonly mapping_hash: string;
  readonly validation_hash: string;
}

export function parseApproveImport(body: unknown): ApproveImportInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['mapping_hash', 'validation_hash']);
  const mappingHash = requireString(b, 'mapping_hash');
  if (mappingHash === undefined) errors.push({ path: 'mapping_hash', reason: 'required' });
  const validationHash = requireString(b, 'validation_hash');
  if (validationHash === undefined) errors.push({ path: 'validation_hash', reason: 'required' });
  if (errors.length > 0 || mappingHash === undefined || validationHash === undefined) invalid(errors);
  return { mapping_hash: mappingHash, validation_hash: validationHash };
}

export interface ExecuteImportInput {
  readonly approval_token: string;
}

export function parseExecuteImport(body: unknown): ExecuteImportInput {
  const b = parseBody(body);
  const errors = unexpectedKeys(b, ['approval_token']);
  const approvalToken = requireString(b, 'approval_token');
  if (approvalToken === undefined || approvalToken.length > 512) {
    errors.push({ path: 'approval_token', reason: 'required' });
  }
  if (errors.length > 0 || approvalToken === undefined) invalid(errors);
  return { approval_token: approvalToken };
}

export function parseLimitQuery(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    invalid([{ path: 'limit', reason: 'must be an integer between 1 and 100' }]);
  }
  return value;
}

export function parseCursorQuery(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    invalid([{ path: 'cursor', reason: 'invalid' }]);
  }
  return raw;
}

export function requiredUuidQuery(raw: unknown, path: string): string {
  if (raw === undefined) validationFailed([{ path, reason: 'required' }]);
  if (!isUuid(raw)) validationFailed([{ path, reason: 'invalid' }]);
  return raw;
}

export function optionalUuidQuery(raw: unknown, path: string): string | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) || !isUuid(raw)) validationFailed([{ path, reason: 'invalid' }]);
  return raw;
}

export function uuidParam(params: unknown, name: string): string {
  const record = isPlainObject(params) ? params : {};
  const value = record[name];
  if (!isUuid(value)) validationFailed([{ path: name, reason: 'invalid' }]);
  return value;
}

const FILTER_FIELD_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const FILTER_CMPS = new Set(['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'is_null', 'not_null']);
const FILTER_NULL_CMPS = new Set(['is_null', 'not_null']);

// The filter query parameter carries a JSON-encoded FilterAst from
// domain-ports. Anything that is not a valid typed AST is rejected with
// VALIDATION_ERROR; the AST is never interpolated into SQL.
export function parseFilterQuery(raw: unknown): FilterAst | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') {
    validationFailed([{ path: 'filter', reason: 'invalid' }]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    validationFailed([{ path: 'filter', reason: 'invalid_json' }]);
  }
  const node = parseFilterNode(parsed, 'filter');
  if (!('op' in node)) {
    validationFailed([{ path: 'filter', reason: 'invalid' }]);
  }
  return node;
}

function parseFilterNode(value: unknown, path: string): FilterClause | FilterAst {
  if (!isPlainObject(value)) {
    validationFailed([{ path, reason: 'invalid' }]);
  }
  if ('op' in value || 'clauses' in value) {
    const errors = unexpectedKeys(value, ['op', 'clauses']);
    const op = value.op === 'and' || value.op === 'or' ? value.op : undefined;
    if (op === undefined) errors.push({ path: `${path}.op`, reason: 'invalid' });
    const rawClauses = value.clauses;
    const clauses: Array<FilterClause | FilterAst> = [];
    if (!Array.isArray(rawClauses)) {
      errors.push({ path: `${path}.clauses`, reason: 'required' });
    } else {
      rawClauses.forEach((clause, index) => {
        try {
          clauses.push(parseFilterNode(clause, `${path}.clauses[${index}]`));
        } catch (error) {
          if (error instanceof DomainError) {
            errors.push(...(error.details ?? [{ path: `${path}.clauses[${index}]`, reason: 'invalid' }]));
          } else {
            throw error;
          }
        }
      });
    }
    if (errors.length > 0 || op === undefined) invalid(errors);
    return { op, clauses };
  }

  const errors = unexpectedKeys(value, ['field', 'cmp', 'value']);
  const field = value.field;
  if (typeof field !== 'string' || !FILTER_FIELD_PATTERN.test(field)) {
    errors.push({ path: `${path}.field`, reason: 'invalid' });
  }
  const cmp = value.cmp;
  const validCmp = typeof cmp === 'string' && FILTER_CMPS.has(cmp);
  if (!validCmp) errors.push({ path: `${path}.cmp`, reason: 'invalid' });
  const hasValue = 'value' in value;
  let clauseValue: string | number | boolean | null | undefined;
  if (hasValue) {
    const raw = value.value;
    if (raw === null || ['string', 'number', 'boolean'].includes(typeof raw)) {
      clauseValue = raw as string | number | boolean | null;
    } else {
      errors.push({ path: `${path}.value`, reason: 'invalid' });
    }
  }
  if (validCmp && !FILTER_NULL_CMPS.has(cmp as string) && !hasValue) {
    errors.push({ path: `${path}.value`, reason: 'required' });
  }
  if (errors.length > 0) invalid(errors);
  return {
    field: field as string,
    cmp: cmp as FilterClause['cmp'],
    ...(hasValue ? { value: clauseValue ?? null } : {}),
  };
}
