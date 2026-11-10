import type { RowErrorView, ValidationView } from '../wizard.ts';

export type DuplicateExample = {
  tableKey: string;
  rowNumber: number;
  field: string;
  remediation?: string;
};

export type DuplicateNotice = {
  // Rows in this file that collide with records the workspace already has.
  duplicateRows: number;
  // The file itself matches an earlier import (prior_import_id or a
  // DUPLICATE_ARTIFACT warning).
  priorImport: boolean;
  examples: DuplicateExample[];
};

// Reads only what the Validation payload and ImportStatus already expose:
// DUPLICATE_KEY row errors, status.prior_import_id and DUPLICATE_ARTIFACT
// warnings. No invented fields.
export function duplicateNotice(
  validation: ValidationView | null,
  priorImportId: string | null | undefined,
  warnings: readonly string[] = [],
): DuplicateNotice {
  const errors = ((validation?.errors ?? []) as unknown as RowErrorView[]).filter(
    (item) => item.error_code === 'DUPLICATE_KEY',
  );
  const allWarnings = [...(validation?.warnings ?? []), ...warnings];
  return {
    duplicateRows: errors.length,
    priorImport:
      (typeof priorImportId === 'string' && priorImportId.length > 0) ||
      allWarnings.includes('DUPLICATE_ARTIFACT'),
    examples: errors.slice(0, 5).map((item) => ({
      tableKey: item.table_key ?? '',
      rowNumber: item.row_number ?? 0,
      field: item.field ?? '',
      remediation: item.remediation,
    })),
  };
}

export function duplicateHeadline(notice: DuplicateNotice): string {
  if (notice.duplicateRows > 0) {
    return `${notice.duplicateRows} row${notice.duplicateRows === 1 ? '' : 's'} look like records you already have.`;
  }
  return 'This file matches an import you ran before.';
}
