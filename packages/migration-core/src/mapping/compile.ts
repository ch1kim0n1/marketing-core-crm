import { createHash } from 'node:crypto';

import { stableStringify } from '@bc/domain';
import { DomainError } from '@bc/contracts';
import type {
  CompiledPlan,
  ImportTargetType,
  MappingField,
  MappingIr,
  MappingRelationship,
} from '@bc/contracts';

import { transformArgsErrors } from './validate.ts';

export const COMPILER_VERSION = 'mapping-compiler/1';

export interface CompileMappingInput {
  ir: MappingIr;
  irSha256: string;
  artifactSha256: string;
  columns: string[];
  targetType: ImportTargetType;
  relationTypeKeys: string[];
}

/** Plan plus the target schema needed by applyPlan. The extra property is
 * part of compiled_json, so compiled_sha256 covers it deterministically. */
export interface CompiledPlanWithSchema extends CompiledPlan {
  target_schema_json: Record<string, unknown>;
}

function schemaProperties(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties;
  return typeof props === 'object' && props !== null && !Array.isArray(props)
    ? (props as Record<string, unknown>)
    : {};
}

function schemaRequired(schema: Record<string, unknown>): string[] {
  const required = schema.required;
  return Array.isArray(required) ? required.filter((r): r is string => typeof r === 'string') : [];
}

// Source columns read by a field: the primary source plus any columns named
// inside transform args (currency_field, concat sources).
function fieldSourceColumns(field: MappingField): string[] {
  const columns = [field.source];
  const args = field.args;
  if (args && typeof args === 'object') {
    const currencyField = (args as Record<string, unknown>).currency_field;
    if (typeof currencyField === 'string') columns.push(currencyField);
    const sources = (args as Record<string, unknown>).sources;
    if (Array.isArray(sources)) {
      for (const s of sources) if (typeof s === 'string') columns.push(s);
    }
  }
  return columns;
}

export function compileMapping(input: CompileMappingInput): CompiledPlanWithSchema {
  const { ir, targetType } = input;
  const errors: Array<{ path: string; reason: string }> = [];

  if (targetType.status !== 'published') {
    errors.push({ path: 'target_type', reason: `type ${targetType.key} is ${targetType.status}, not published` });
  }
  if (targetType.key !== ir.target_type) {
    errors.push({ path: 'target_type', reason: `IR targets ${ir.target_type} but ${targetType.key} was supplied` });
  }
  if (targetType.version !== ir.target_type_version) {
    errors.push({
      path: 'target_type_version',
      reason: `IR pins version ${ir.target_type_version} but ${targetType.key} is version ${targetType.version}`,
    });
  }

  const columnSet = new Set(input.columns);
  const properties = schemaProperties(targetType.schema_json);
  const propertySet = new Set(Object.keys(properties));
  const mappedTargets = new Set<string>();
  const usedSources = new Set<string>();

  ir.fields.forEach((field, index) => {
    const base = `fields[${index}]`;
    if (!columnSet.has(field.source)) {
      errors.push({ path: `${base}.source`, reason: `unknown source column "${field.source}"` });
    }
    if (!propertySet.has(field.target)) {
      errors.push({ path: `${base}.target`, reason: `target field "${field.target}" is not in the ${targetType.key} schema` });
    }
    if (mappedTargets.has(field.target)) {
      errors.push({ path: `${base}.target`, reason: `duplicate target field "${field.target}"` });
    }
    mappedTargets.add(field.target);
    for (const sourceColumn of fieldSourceColumns(field)) {
      if (!columnSet.has(sourceColumn)) {
        errors.push({ path: `${base}.args`, reason: `unknown source column "${sourceColumn}"` });
      }
      usedSources.add(sourceColumn);
    }
    errors.push(...transformArgsErrors(field, index).map((e) => ({ path: e.path, reason: e.reason })));
  });

  for (const required of schemaRequired(targetType.schema_json)) {
    if (!mappedTargets.has(required)) {
      errors.push({ path: 'fields', reason: `required target property "${required}" is not covered by a field` });
    }
  }

  for (const keyField of ir.key) {
    if (!mappedTargets.has(keyField)) {
      errors.push({ path: 'key', reason: `key entry "${keyField}" is not a mapped target` });
    }
  }

  const relationKeys = new Set(input.relationTypeKeys);
  ir.relationships.forEach((rel: MappingRelationship, index: number) => {
    if (!columnSet.has(rel.source_field)) {
      errors.push({ path: `relationships[${index}].source_field`, reason: `unknown source column "${rel.source_field}"` });
    }
    usedSources.add(rel.source_field);
    if (!relationKeys.has(rel.relation_type)) {
      errors.push({ path: `relationships[${index}].relation_type`, reason: `unknown relation type "${rel.relation_type}"` });
    }
  });

  if (errors.length > 0) {
    throw new DomainError('VALIDATION_ERROR', 'Mapping IR cannot be compiled', errors);
  }

  const unmappedColumns = input.columns.filter((column) => !usedSources.has(column));

  const plan: CompiledPlanWithSchema = {
    compiler_version: COMPILER_VERSION,
    ir_sha256: input.irSha256,
    artifact_sha256: input.artifactSha256,
    table: ir.source.table,
    target_type_id: targetType.id,
    target_type_key: targetType.key,
    target_type_version: targetType.version,
    key: [...ir.key],
    fields: ir.fields.map((field) => ({ ...field, args: field.args === undefined ? undefined : { ...field.args } })),
    relationships: ir.relationships.map((rel) => ({ ...rel })),
    on_duplicate: ir.on_duplicate,
    unmatched_relation: ir.unmatched_relation,
    unmapped_columns: unmappedColumns,
    target_schema_json: targetType.schema_json,
  };
  return plan;
}

export function compiledPlanSha256(plan: CompiledPlan): string {
  return createHash('sha256').update(stableStringify(plan), 'utf8').digest('hex');
}

export function sourceRowKey(artifactSha256: string, tableKey: string, rowNumber: number): string {
  return createHash('sha256').update(`${artifactSha256}:${tableKey}:${rowNumber}`, 'utf8').digest('hex');
}
