// Client-side helpers for the contacts bulk bar: copy emails and export the
// selected rows as CSV. Pure functions so they are unit tested directly.

export type RowWithData = { id: string; data: Record<string, unknown> };

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function emailsFromRows(rows: readonly RowWithData[]): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const row of rows) {
    const email = row.data.email;
    if (typeof email !== 'string') continue;
    const trimmed = email.trim();
    if (!trimmed || seen.has(trimmed.toLowerCase())) continue;
    seen.add(trimmed.toLowerCase());
    emails.push(trimmed);
  }
  return emails;
}

export function copyEmailsText(rows: readonly RowWithData[]): string {
  return emailsFromRows(rows).join('\n');
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

// RFC 4180 style CSV. A leading = + - @ tab or CR gets an apostrophe so
// spreadsheet apps do not run the value as a formula.
export function rowsToCsv(rows: readonly RowWithData[], columns: readonly string[]): string {
  const header = columns.map(csvEscape).join(',');
  const lines = rows.map((row) =>
    columns
      .map((column) => {
        let value = cell(row.data[column]);
        if (/^[=+\-@\t\r]/.test(value)) value = `'${value}`;
        return csvEscape(value);
      })
      .join(','),
  );
  return [header, ...lines].join('\r\n') + '\r\n';
}

export function downloadCsv(filename: string, csv: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
