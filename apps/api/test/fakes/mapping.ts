import { isUuid } from '../../src/tenancy.ts';
import type { MappingIr, TransformName } from '@bc/contracts';
import type { MappingValidator } from '../../src/imports.ts';

// In-memory stand-in for validateMappingIr from @bc/migration-core. Mirrors
// mapping-ir.v1.schema.json plus the transform args rules in import-ports.ts
// closely enough for contract tests. Swap for the real package export when mig
// lands it; the route contract is the MappingValidator interface.

const TRANSFORMS = new Set<TransformName>([
  'identity',
  'trim',
  'trim_lower',
  'parse_iso_date',
  'parse_decimal_minor_units',
  'map_enum',
  'concat',
  'constant',
]);

const NO_ARG_TRANSFORMS = new Set<TransformName>([
  'identity',
  'trim',
  'trim_lower',
  'parse_iso_date',
]);

const TOP_LEVEL_KEYS = new Set([
  'version',
  'source',
  'target_type',
  'target_type_version',
  'key',
  'fields',
  'relationships',
  'on_duplicate',
  'unmatched_relation',
]);

const FIELD_KEYS = new Set(['source', 'target', 'transform', 'args']);
const RELATIONSHIP_KEYS = new Set([
  'source_field',
  'target_type',
  'lookup_field',
  'relation_type',
  'on_missing',
]);

interface ValidationError {
  path: string;
  reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unexpected(value: Record<string, unknown>, allowed: ReadonlySet<string>, path: string, errors: ValidationError[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push({ path: `${path}.${key}`, reason: 'unexpected_field' });
  }
}

function checkTransformArgs(field: Record<string, unknown>, path: string, errors: ValidationError[]): void {
  const transform = field.transform as TransformName;
  const args = field.args;
  if (args !== undefined && !isRecord(args)) {
    errors.push({ path: `${path}.args`, reason: 'must be an object' });
    return;
  }
  const record = (args ?? {}) as Record<string, unknown>;
  if (NO_ARG_TRANSFORMS.has(transform)) {
    if (args !== undefined && Object.keys(record).length > 0) {
      errors.push({ path: `${path}.args`, reason: 'transform takes no args' });
    }
    return;
  }
  switch (transform) {
    case 'parse_decimal_minor_units': {
      if (typeof record.currency_field !== 'string' || record.currency_field.length === 0) {
        errors.push({ path: `${path}.args.currency_field`, reason: 'required' });
      }
      break;
    }
    case 'map_enum': {
      const values = record.values;
      if (
        !isRecord(values) ||
        Object.keys(values).length === 0 ||
        !Object.values(values).every((item) => typeof item === 'string')
      ) {
        errors.push({ path: `${path}.args.values`, reason: 'required' });
      }
      if (record.default !== undefined && typeof record.default !== 'string') {
        errors.push({ path: `${path}.args.default`, reason: 'invalid' });
      }
      break;
    }
    case 'concat': {
      const sources = record.sources;
      if (
        !Array.isArray(sources) ||
        sources.length < 2 ||
        sources.length > 10 ||
        !sources.every((item) => typeof item === 'string' && item.length > 0)
      ) {
        errors.push({ path: `${path}.args.sources`, reason: 'invalid' });
      }
      if (record.separator !== undefined && (typeof record.separator !== 'string' || record.separator.length > 10)) {
        errors.push({ path: `${path}.args.separator`, reason: 'invalid' });
      }
      break;
    }
    case 'constant': {
      const value = record.value;
      const valid =
        (typeof value === 'string' && value.length <= 1000) ||
        typeof value === 'number' ||
        typeof value === 'boolean';
      if (!valid) errors.push({ path: `${path}.args.value`, reason: 'required' });
      break;
    }
    default:
      break;
  }
}

export function createFakeMappingValidator(): MappingValidator {
  return {
    validateMappingIr(ir: unknown) {
      const errors: ValidationError[] = [];
      if (!isRecord(ir)) {
        return { ok: false as const, errors: [{ path: 'mapping_ir', reason: 'must be an object' }] };
      }
      unexpected(ir, TOP_LEVEL_KEYS, 'mapping_ir', errors);
      if (ir.version !== '1') errors.push({ path: 'mapping_ir.version', reason: 'invalid' });

      const source = ir.source;
      if (!isRecord(source)) {
        errors.push({ path: 'mapping_ir.source', reason: 'required' });
      } else {
        unexpected(source, new Set(['artifact_id', 'table']), 'mapping_ir.source', errors);
        if (!isUuid(source.artifact_id)) {
          errors.push({ path: 'mapping_ir.source.artifact_id', reason: 'invalid' });
        }
        if (typeof source.table !== 'string' || source.table.length === 0 || source.table.length > 255) {
          errors.push({ path: 'mapping_ir.source.table', reason: 'invalid' });
        }
      }

      if (typeof ir.target_type !== 'string' || !/^[a-z][a-z0-9_]*$/.test(ir.target_type) || ir.target_type.length > 100) {
        errors.push({ path: 'mapping_ir.target_type', reason: 'invalid' });
      }
      if (typeof ir.target_type_version !== 'number' || !Number.isInteger(ir.target_type_version) || ir.target_type_version < 1) {
        errors.push({ path: 'mapping_ir.target_type_version', reason: 'invalid' });
      }
      if (
        !Array.isArray(ir.key) ||
        ir.key.length > 10 ||
        new Set(ir.key).size !== ir.key.length ||
        !ir.key.every((item) => typeof item === 'string' && item.length > 0)
      ) {
        errors.push({ path: 'mapping_ir.key', reason: 'invalid' });
      }
      if (ir.on_duplicate !== 'review' && ir.on_duplicate !== 'skip' && ir.on_duplicate !== 'reject') {
        errors.push({ path: 'mapping_ir.on_duplicate', reason: 'invalid' });
      }
      if (ir.unmatched_relation !== 'quarantine' && ir.unmatched_relation !== 'reject') {
        errors.push({ path: 'mapping_ir.unmatched_relation', reason: 'invalid' });
      }

      if (!Array.isArray(ir.fields) || ir.fields.length < 1 || ir.fields.length > 500) {
        errors.push({ path: 'mapping_ir.fields', reason: 'invalid' });
      } else {
        ir.fields.forEach((field, index) => {
          const path = `mapping_ir.fields[${index}]`;
          if (!isRecord(field)) {
            errors.push({ path, reason: 'must be an object' });
            return;
          }
          unexpected(field, FIELD_KEYS, path, errors);
          if (typeof field.source !== 'string' || field.source.length === 0) {
            errors.push({ path: `${path}.source`, reason: 'required' });
          }
          if (typeof field.target !== 'string' || !/^[a-z][a-z0-9_]*$/.test(field.target)) {
            errors.push({ path: `${path}.target`, reason: 'invalid' });
          }
          if (typeof field.transform !== 'string' || !TRANSFORMS.has(field.transform as TransformName)) {
            errors.push({ path: `${path}.transform`, reason: 'invalid' });
          } else {
            checkTransformArgs(field, path, errors);
          }
        });
      }

      if (!Array.isArray(ir.relationships) || ir.relationships.length > 100) {
        errors.push({ path: 'mapping_ir.relationships', reason: 'invalid' });
      } else {
        ir.relationships.forEach((rel, index) => {
          const path = `mapping_ir.relationships[${index}]`;
          if (!isRecord(rel)) {
            errors.push({ path, reason: 'must be an object' });
            return;
          }
          unexpected(rel, RELATIONSHIP_KEYS, path, errors);
          for (const key of ['source_field', 'target_type', 'lookup_field', 'relation_type'] as const) {
            if (typeof rel[key] !== 'string' || (rel[key] as string).length === 0) {
              errors.push({ path: `${path}.${key}`, reason: 'required' });
            }
          }
          if (rel.on_missing !== 'quarantine' && rel.on_missing !== 'reject') {
            errors.push({ path: `${path}.on_missing`, reason: 'invalid' });
          }
        });
      }

      if (errors.length > 0) return { ok: false as const, errors };
      return { ok: true as const, ir: ir as unknown as MappingIr };
    },
  };
}
