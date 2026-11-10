import { stableStringify } from '@bc/domain';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import ajvFormatsPlugin from 'ajv-formats';

import mappingIrSchema from '../../../contracts/schemas/mapping-ir.v1.schema.json' with { type: 'json' };

// Same ajv setup as @bc/db schema validation: draft 2020-12, all errors,
// non-strict so unknown formats degrade to plain type checks.
type AddFormats = (ajv: Ajv2020) => Ajv2020;
const addFormats = ajvFormatsPlugin as unknown as AddFormats;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const compiledCache = new Map<string, ValidateFunction>();

export const MAPPING_IR_SCHEMA = mappingIrSchema as Record<string, unknown>;

export function compileJsonSchema(schema: Record<string, unknown>): ValidateFunction {
  const key = stableStringify(schema);
  let validate = compiledCache.get(key);
  if (validate === undefined) {
    validate = ajv.compile(schema);
    compiledCache.set(key, validate);
  }
  return validate;
}

export function firstJsonSchemaError(validate: ValidateFunction): { path: string; reason: string }[] {
  return (validate.errors ?? []).map((error: ErrorObject) => ({
    path: error.instancePath === '' ? '/' : error.instancePath,
    reason: error.message ?? 'does not match schema',
  }));
}
