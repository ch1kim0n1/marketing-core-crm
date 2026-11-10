export const PARSER_VERSION = '1.0.0';

export interface ImportLimits {
  maxBytes: number;
  maxDecompressedBytes: number;
  maxRows: number;
  maxNestingDepth: number;
}

export interface SourceRow {
  row_number: number;
  values: Record<string, string | null>;
}

export interface ParsedTable {
  key: string;
  columns: string[];
  rows: AsyncIterable<SourceRow>;
}

export interface ParsedArtifact {
  sha256: string;
  parser_version: string;
  tables: ParsedTable[];
  warnings: string[];
}

export type InferredType =
  | 'string'
  | 'integer'
  | 'decimal'
  | 'date'
  | 'datetime'
  | 'boolean'
  | 'email'
  | 'array'
  | 'empty';

export interface ProfileColumn {
  name: string;
  inferred_type: InferredType;
  null_ratio: number;
  unique_ratio: number;
  evidence: string[];
}

export interface RelationCandidate {
  source_column: string;
  target_table: string;
  target_column: string;
  overlap_ratio: number;
  confidence: number;
  evidence: string[];
}

export interface DetectedSource {
  system: 'hubspot' | 'pipedrive';
  object: 'contacts' | 'companies' | 'deals' | 'persons' | 'organizations';
  confidence: number;
}

export interface ProfileTable {
  key: string;
  row_count: number;
  columns: ProfileColumn[];
  key_candidates: string[];
  relation_candidates: RelationCandidate[];
  /** Set only when header names match a known CRM export signature. */
  detected_source?: DetectedSource;
}

export interface ImportProfile {
  artifact_sha256: string;
  parser_version: string;
  tables: ProfileTable[];
  warnings: string[];
}

export type ImportErrorCode =
  | 'UPLOAD_TOO_LARGE'
  | 'DECOMPRESSION_LIMIT_EXCEEDED'
  | 'UNSAFE_ARCHIVE_PATH'
  | 'INVALID_JSON'
  | 'NESTING_LIMIT_EXCEEDED'
  | 'VALIDATION_ERROR';

export class ImportError extends Error {
  readonly code: ImportErrorCode;

  constructor(code: ImportErrorCode, message: string) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
  }
}

export function fail(code: ImportErrorCode, message: string): never {
  throw new ImportError(code, message);
}

export interface RowBudget {
  remaining: number;
}

export function consumeRow(budget: RowBudget | undefined): void {
  if (!budget) return;
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    throw new ImportError('VALIDATION_ERROR', 'Row count exceeds the configured maxRows limit');
  }
}
