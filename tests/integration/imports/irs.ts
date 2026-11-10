// MappingIr builders for the F01-F13 fixture tests. Each builder produces
// the IR a reviewer would approve for that fixture, pinned to the artifact id
// the API assigns at upload time.

import type {
  MappingField,
  MappingIr,
  MappingRelationship,
  Uuid,
} from '../../../packages/contracts/src/index.ts';

export function field(
  source: string,
  target: string,
  transform: MappingField['transform'] = 'trim',
  args?: Record<string, unknown>,
): MappingField {
  return { source, target, transform, ...(args !== undefined ? { args } : {}) };
}

export function relationship(
  sourceField: string,
  targetType: string,
  lookupField: string,
  relationType: string,
  onMissing: 'quarantine' | 'reject' = 'quarantine',
): MappingRelationship {
  return {
    source_field: sourceField,
    target_type: targetType,
    lookup_field: lookupField,
    relation_type: relationType,
    on_missing: onMissing,
  };
}

export interface IrOptions {
  readonly artifactId: Uuid;
  readonly table: string;
  readonly targetType: string;
  readonly key: readonly string[];
  readonly fields: readonly MappingField[];
  readonly relationships?: readonly MappingRelationship[];
  readonly onDuplicate?: MappingIr['on_duplicate'];
  readonly unmatchedRelation?: MappingIr['unmatched_relation'];
  readonly targetTypeVersion?: number;
}

export function ir(options: IrOptions): MappingIr {
  return {
    version: '1',
    source: { artifact_id: options.artifactId, table: options.table },
    target_type: options.targetType,
    target_type_version: options.targetTypeVersion ?? 1,
    key: [...options.key],
    fields: [...options.fields],
    relationships: [...(options.relationships ?? [])],
    on_duplicate: options.onDuplicate ?? 'review',
    unmatched_relation: options.unmatchedRelation ?? 'quarantine',
  };
}

// Shared field sets matching the fixture expected manifests.

export function contactCoreFields(): MappingField[] {
  return [
    field('Full Name', 'name', 'trim'),
    field('Email', 'email', 'trim_lower'),
  ];
}

export function companyFields(): MappingField[] {
  return [
    field('company_id', 'external_id', 'trim'),
    field('name', 'name', 'trim'),
    field('domain', 'domain', 'trim'),
  ];
}

export function contactCompanyRelationship(): MappingRelationship {
  return relationship('CompanyID', 'company', 'external_id', 'contact_company', 'quarantine');
}

export function dealFields(): MappingField[] {
  return [
    field('deal_id', 'external_id', 'trim'),
    field('Title', 'title', 'trim'),
    field('Amount', 'amount_minor', 'parse_decimal_minor_units', { currency_field: 'Currency' }),
    field('Currency', 'currency', 'trim'),
    field('Expected Close', 'expected_close', 'parse_iso_date'),
  ];
}
