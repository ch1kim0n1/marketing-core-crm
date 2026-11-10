import type { components } from '@bc/contracts';

import type { ImportProfile, MappingIR, ProfileTable, RelationCandidate, SuggestedMapping } from '../mocks/fixtures.ts';

type Schema = components['schemas'];

export type WizardStepKey = 'choose' | 'upload' | 'inspect' | 'map' | 'done';

export const WIZARD_STEPS: { key: WizardStepKey; label: string }[] = [
  { key: 'choose', label: 'Choose' },
  { key: 'upload', label: 'Upload' },
  { key: 'inspect', label: 'Inspect' },
  { key: 'map', label: 'Map' },
];

export function stepForState(state: string): WizardStepKey {
  switch (state) {
    case 'AWAITING_UPLOAD':
      return 'upload';
    case 'PROFILE_READY':
      return 'inspect';
    case 'MAPPING_REVIEW':
    case 'VALIDATED':
      return 'map';
    case 'COMPLETED':
      return 'done';
    case 'FAILED':
      return 'inspect';
    case 'CANCELLED':
      return 'map';
    default:
      return 'upload';
  }
}

export type ImportStatus = Schema['ImportStatusEnvelope']['data'];
export type ProfileResponse = ImportProfile & { suggested_mappings?: SuggestedMapping[] };
export type ProfileTableView = Omit<ProfileTable, 'relation_candidates'> & {
  relation_candidates: RelationCandidate[];
};
export type ValidationView = Schema['Validation'];
export type ReconciliationView = Schema['Reconciliation'];

export type ApiErrorInfo = { code: string; message: string };

export function extractApiError(error: unknown): ApiErrorInfo {
  if (error && typeof error === 'object' && 'error' in error) {
    const inner = (error as { error?: { code?: string; message?: string } }).error;
    if (inner?.code) {
      return { code: inner.code, message: inner.message ?? inner.code };
    }
  }
  return { code: 'UNKNOWN', message: 'Something went wrong. Try again.' };
}

export const SUPPORTED_FORMATS = '.csv, .json';
export const MAX_UPLOAD_LABEL = '25 MB';

// Target fields mirror tests/fixtures/object-types.v1.json (published v1).
export const TARGET_FIELDS: Record<string, { key: string; label: string }[]> = {
  contact: [
    { key: 'external_id', label: 'External ID' },
    { key: 'name', label: 'Name' },
    { key: 'email', label: 'Email' },
    { key: 'phone', label: 'Phone' },
    { key: 'lifecycle_stage', label: 'Lifecycle stage' },
    { key: 'source', label: 'Source' },
    { key: 'notes', label: 'Notes' },
  ],
  company: [
    { key: 'external_id', label: 'External ID' },
    { key: 'name', label: 'Name' },
    { key: 'domain', label: 'Domain' },
    { key: 'industry', label: 'Industry' },
  ],
  deal: [
    { key: 'external_id', label: 'External ID' },
    { key: 'title', label: 'Title' },
    { key: 'amount_minor', label: 'Amount (minor units)' },
    { key: 'currency', label: 'Currency' },
    { key: 'stage', label: 'Stage' },
    { key: 'expected_close', label: 'Expected close' },
  ],
};

export const TRANSFORMS: { key: MappingIR['fields'][number]['transform']; label: string }[] = [
  { key: 'identity', label: 'Keep as is' },
  { key: 'trim', label: 'Trim spaces' },
  { key: 'trim_lower', label: 'Trim and lowercase' },
  { key: 'parse_iso_date', label: 'Parse date' },
  { key: 'parse_decimal_minor_units', label: 'Parse decimal' },
  { key: 'map_enum', label: 'Map values' },
  { key: 'concat', label: 'Join columns' },
  { key: 'constant', label: 'Fixed value' },
];

export type FieldDraft = {
  source: string;
  target: string;
  transform: MappingIR['fields'][number]['transform'];
  skipped: boolean;
};

export type TableDraft = {
  tableKey: string;
  targetType: string;
  keyFields: string[];
  fields: FieldDraft[];
  relationships: MappingIR['relationships'];
  onDuplicate: MappingIR['on_duplicate'];
  unmatchedRelation: MappingIR['unmatched_relation'];
};

export function draftsFromProfile(profile: ProfileResponse): TableDraft[] {
  const suggestions = profile.suggested_mappings ?? [];
  return profile.tables.map((table) => {
    const suggestion = suggestions.find((mapping) => mapping.source.table === table.key);
    const suggestedBySource = new Map((suggestion?.fields ?? []).map((field) => [field.source, field]));
    const fields: FieldDraft[] = table.columns.map((column) => {
      const suggested = suggestedBySource.get(column.name);
      const unmappable = column.inferred_type === 'array';
      return {
        source: column.name,
        target: unmappable ? '' : (suggested?.target ?? ''),
        transform: suggested?.transform ?? 'identity',
        skipped: unmappable || !suggested,
      };
    });
    return {
      tableKey: table.key,
      targetType: suggestion?.target_type ?? 'contact',
      keyFields: [...(suggestion?.key ?? [])],
      fields,
      relationships: (suggestion?.relationships ?? []).map((rel) => ({ ...rel })),
      onDuplicate: suggestion?.on_duplicate ?? 'review',
      unmatchedRelation: suggestion?.unmatched_relation ?? 'quarantine',
    };
  });
}

export function draftToMappingIR(draft: TableDraft, artifactId: string): MappingIR {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: draft.tableKey },
    target_type: draft.targetType,
    target_type_version: 1,
    key: draft.keyFields,
    fields: draft.fields
      .filter((field) => !field.skipped && field.target.length > 0)
      .map((field) => ({
        source: field.source,
        target: field.target,
        transform: field.transform,
      })),
    relationships: draft.relationships,
    on_duplicate: draft.onDuplicate,
    unmatched_relation: draft.unmatchedRelation,
  };
}

export function unresolvedFields(draft: TableDraft): FieldDraft[] {
  return draft.fields.filter((field) => !field.skipped && field.target.length === 0);
}

export function unmappableColumns(profile: ProfileResponse, tableKey: string): string[] {
  const table = profile.tables.find((item) => item.key === tableKey);
  if (!table) return [];
  return table.columns.filter((column) => column.inferred_type === 'array').map((column) => column.name);
}
