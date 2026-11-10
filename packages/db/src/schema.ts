import { stableStringify } from '@bc/domain';
import { DomainError } from '@bc/contracts';

import { Ajv2020 } from 'ajv/dist/2020.js';
import ajvFormatsPlugin from 'ajv-formats';

// JSON Schema validation for object data and published type schemas.
// Schemas use draft 2020-12 (see tests/fixtures/object-types.v1.json).
// Compiled validators are cached by canonical schema text; published type
// schemas are immutable so cache entries cannot go stale.

export interface SchemaValidator {
  /** Throws VALIDATION_ERROR when data does not satisfy schema. */
  validateData(schema: Record<string, unknown>, data: Record<string, unknown>): void;
  /** Throws VALIDATION_ERROR when schema itself does not compile. */
  assertSchemaCompiles(schema: Record<string, unknown>): void;
}

// ajv-formats is CommonJS; its default export is the plugin function. The
// package types do not line up under NodeNext, so the signature is asserted
// locally. The plugin returns the same ajv instance it receives.
type AddFormats = (ajv: Ajv2020) => Ajv2020;
const addFormats = ajvFormatsPlugin as unknown as AddFormats;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

function validatorCacheKey(schema: Record<string, unknown>): string {
  return stableStringify(schema);
}

export function createSchemaValidator(): SchemaValidator {
  const cache = new Map<string, ReturnType<typeof ajv.compile>>();

  function compile(schema: Record<string, unknown>) {
    const key = validatorCacheKey(schema);
    let validate = cache.get(key);
    if (validate === undefined) {
      try {
        validate = ajv.compile(schema);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new DomainError('VALIDATION_ERROR', `Object type schema is not a valid JSON Schema: ${reason}`);
      }
      cache.set(key, validate);
    }
    return validate;
  }

  return {
    validateData(schema, data) {
      const validate = compile(schema);
      if (validate(data)) return;
      const details = (validate.errors ?? []).map((error) => ({
        path: error.instancePath === '' ? '/' : error.instancePath,
        reason: error.message ?? 'does not match schema',
      }));
      throw new DomainError('VALIDATION_ERROR', 'Object data does not match the type schema', details);
    },
    assertSchemaCompiles(schema) {
      compile(schema);
    },
  };
}
