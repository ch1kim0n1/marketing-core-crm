import { stableStringify } from '@bc/domain';
import type { components } from '@bc/contracts';

import type { ImportProfile, MappingIR, ProfileTable, RelationCandidate, SuggestedMapping } from '../mocks/fixtures.ts';

type Schema = components['schemas'];

export type WizardStepKey =
  | 'choose'
  | 'upload'
  | 'inspect'
  | 'map'
  | 'validate'
  | 'approve'
  | 'progress'
  | 'reconcile';

export const WIZARD_STEPS: { key: WizardStepKey; label: string }[] = [
  { key: 'choose', label: 'Choose' },
  { key: 'upload', label: 'Upload' },
  { key: 'inspect', label: 'Inspect' },
  { key: 'map', label: 'Map' },
  { key: 'validate', label: 'Check' },
  { key: 'approve', label: 'Approve' },
  { key: 'progress', label: 'Run' },
  { key: 'reconcile', label: 'Finish' },
];

export type ScreenStep = WizardStepKey | 'failed' | 'cancelled';

// Maps the server-side import state machine (import-ports.ts) to the screen
// the wizard should show. Refreshing the page lands on the same step.
export function stepForState(state: string): ScreenStep {
  switch (state) {
    case 'CREATED':
    case 'UPLOADING':
    case 'UPLOADED':
    case 'SCANNING':
      return 'upload';
    case 'PROFILED':
    case 'MAPPING_PROPOSED':
      return 'inspect';
    case 'REVIEW_REQUIRED':
      return 'map';
    case 'VALIDATING':
    case 'VALIDATED':
      return 'validate';
    case 'AWAITING_APPROVAL':
      return 'approve';
    case 'APPROVED':
    case 'IMPORTING':
    case 'RECONCILING':
    case 'CANCEL_REQUESTED':
      return 'progress';
    case 'COMPLETE':
    case 'NEEDS_REVIEW':
      return 'reconcile';
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'upload';
  }
}

export function isTerminalState(state: string): boolean {
  return state === 'COMPLETE' || state === 'NEEDS_REVIEW' || state === 'FAILED' || state === 'CANCELLED';
}

// Plain-language labels for the progress screen.
export function stateLabel(state: string): string {
  switch (state) {
    case 'UPLOADING':
      return 'Uploading your file';
    case 'UPLOADED':
      return 'File received, getting ready';
    case 'SCANNING':
      return 'Reading your file';
    case 'PROFILED':
      return 'File read';
    case 'MAPPING_PROPOSED':
      return 'Suggesting a mapping';
    case 'REVIEW_REQUIRED':
      return 'Waiting for you to check the mapping';
    case 'VALIDATING':
      return 'Checking every row';
    case 'VALIDATED':
      return 'Check finished';
    case 'AWAITING_APPROVAL':
      return 'Waiting for your approval';
    case 'APPROVED':
      return 'Approved, getting ready to import';
    case 'IMPORTING':
      return 'Importing your rows';
    case 'RECONCILING':
      return 'Counting what was imported';
    case 'COMPLETE':
      return 'Import complete';
    case 'NEEDS_REVIEW':
      return 'Import finished, a few rows need a look';
    case 'FAILED':
      return 'Import failed';
    case 'CANCEL_REQUESTED':
      return 'Stopping the import';
    case 'CANCELLED':
      return 'Import cancelled';
    default:
      return 'Working on your import';
  }
}

export type ImportStatus = Schema['ImportStatusEnvelope']['data'];
export type ImportStatusWithMapping = ImportStatus & {
  current_mapping?: {
    revision: number;
    mapping_ir: MappingIR;
    mapping_hash: string;
  } | null;
};
export type ProfileResponse = Omit<ImportProfile, 'suggested_mappings'> & {
  suggested_mappings?: SuggestedMapping[];
};

// The contract types validation errors as Record<string, never>. The mock and
// the real worker both emit row errors with these fields.
export type RowErrorView = {
  table_key?: string;
  row_number?: number;
  error_code?: string;
  field?: string;
  remediation?: string;
};
export type ProfileTableView = Omit<ProfileTable, 'relation_candidates'> & {
  relation_candidates: RelationCandidate[];
};
export type ValidationView = Schema['Validation'];
export type ReconciliationView = Schema['Reconciliation'];
export type RejectedRowView = Schema['RejectedRow'];
export type MappingRevisionView = Schema['MappingRevision'];
export type ApprovalView = Schema['ImportApproval'];

export type ApiErrorInfo = { code: string; message: string; requestId?: string };

export function extractApiError(error: unknown): ApiErrorInfo {
  // Already-extracted ApiErrorInfo (for example re-thrown by a queryFn).
  if (error && typeof error === 'object' && 'code' in error && 'message' in error) {
    const candidate = error as { code?: unknown; message?: unknown; requestId?: unknown };
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return {
        code: candidate.code,
        message: candidate.message,
        requestId: typeof candidate.requestId === 'string' ? candidate.requestId : undefined,
      };
    }
  }
  if (error && typeof error === 'object' && 'error' in error) {
    const inner = (error as { error?: { code?: string; message?: string; request_id?: string } }).error;
    if (inner?.code) {
      return {
        code: inner.code,
        message: inner.message ?? inner.code,
        requestId: inner.request_id,
      };
    }
  }
  return { code: 'UNKNOWN', message: 'Something went wrong. Try again.' };
}

export function errorReference(info: ApiErrorInfo): string | null {
  return info.requestId ? `Reference: ${info.requestId}` : null;
}

// Text for the ErrorPanel "Copy details" block: the error code and the request
// id, nothing else. Never includes stack traces or raw payloads.
export function errorDetailsText(info: ApiErrorInfo): string {
  return [`Code: ${info.code}`, `Request ID: ${info.requestId ?? 'not provided'}`].join('\n');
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

const FIELD_SYNONYMS: Record<string, string> = {
  fullname: 'name',
  emailaddress: 'email',
  companyid: 'external_id',
  company_id: 'external_id',
  id: 'external_id',
};

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Deterministic column to field matching used when the profile carries no
// suggested mappings (the real API proposes mappings server-side but does not
// expose them yet, so the client builds a first draft from column names).
export function guessTargetField(columnName: string, targetType: string): string {
  const normalized = normalizeName(columnName);
  const synonym = FIELD_SYNONYMS[normalized] ?? FIELD_SYNONYMS[columnName.toLowerCase()];
  if (synonym) return synonym;
  const fields = TARGET_FIELDS[targetType] ?? TARGET_FIELDS.contact ?? [];
  const exact = fields.find((field) => normalizeName(field.key) === normalized || normalizeName(field.label) === normalized);
  if (exact) return exact.key;
  return '';
}

export function draftsFromProfile(profile: ProfileResponse): TableDraft[] {
  const suggestions = profile.suggested_mappings ?? [];
  return profile.tables.map((table) => {
    const suggestion = suggestions.find((mapping) => mapping.source.table === table.key);
    const targetType = suggestion?.target_type ?? guessTargetType(table);
    const suggestedBySource = new Map((suggestion?.fields ?? []).map((field) => [field.source, field]));
    const fields: FieldDraft[] = table.columns.map((column) => {
      const suggested = suggestedBySource.get(column.name);
      const unmappable = column.inferred_type === 'array';
      const guessed = suggestion ? '' : guessTargetField(column.name, targetType);
      return {
        source: column.name,
        target: unmappable ? '' : (suggested?.target ?? guessed),
        transform: suggested?.transform ?? 'identity',
        skipped: unmappable || (!suggested && !guessed),
      };
    });
    return {
      tableKey: table.key,
      targetType,
      keyFields: [...(suggestion?.key ?? [])],
      fields,
      relationships: (suggestion?.relationships ?? []).map((rel) => ({ ...rel })),
      onDuplicate: suggestion?.on_duplicate ?? 'review',
      unmatchedRelation: suggestion?.unmatched_relation ?? 'quarantine',
    };
  });
}

function guessTargetType(table: ProfileTable): string {
  const names = table.columns.map((column) => normalizeName(column.name));
  if (names.some((name) => ['domain', 'industry'].includes(name))) return 'company';
  // People columns win over a bare "stage": contacts have a lifecycle stage too.
  if (names.some((name) => ['email', 'emailaddress', 'fullname', 'phone', 'firstname', 'lastname'].includes(name))) {
    return 'contact';
  }
  if (names.some((name) => ['amount', 'currency', 'stage', 'title'].includes(name))) return 'deal';
  return 'contact';
}

// Rebuild drafts from a saved MappingIR, used when the server already holds a
// mapping revision (for example after a refresh on the map step).
export function draftsFromMappingIR(profile: ProfileResponse, irs: MappingIR[]): TableDraft[] {
  const base = draftsFromProfile(profile);
  return base.map((draft) => {
    const ir = irs.find((item) => item.source.table === draft.tableKey);
    if (!ir) return draft;
    const byTarget = new Map(ir.fields.map((field) => [field.source, field]));
    return {
      ...draft,
      targetType: ir.target_type,
      keyFields: [...ir.key],
      fields: draft.fields.map((field) => {
        const saved = byTarget.get(field.source);
        if (saved) {
          return { ...field, target: saved.target, transform: saved.transform, skipped: false };
        }
        return field;
      }),
      relationships: ir.relationships.map((rel) => ({ ...rel })),
      onDuplicate: ir.on_duplicate,
      unmatchedRelation: ir.unmatched_relation,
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

export async function mappingHash(ir: MappingIR): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableStringify(ir)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function unresolvedFields(draft: TableDraft): FieldDraft[] {
  return draft.fields.filter((field) => !field.skipped && field.target.length === 0);
}

export function unmappableColumns(profile: ProfileResponse, tableKey: string): string[] {
  const table = profile.tables.find((item) => item.key === tableKey);
  if (!table) return [];
  return table.columns.filter((column) => column.inferred_type === 'array').map((column) => column.name);
}

export function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : hash;
}
