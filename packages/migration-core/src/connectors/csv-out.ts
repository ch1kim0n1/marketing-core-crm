import type { ConnectorProvider } from '@bc/contracts';

import { createHubSpotProvider } from './hubspot.ts';
import { createPipedriveProvider } from './pipedrive.ts';
import { ConnectorError, isRecord, type ApiRow, type ExportLookups } from './types.ts';

// RFC 4180 writer for connector exports. The output uses the exact header
// row and column order of the provider's own export (fixtures f14/f15), so
// detectSource and the preset mapping treat it like a downloaded file.

const TABLES: Record<ConnectorProvider, ReturnType<typeof createHubSpotProvider>['tables']> = {
  hubspot: createHubSpotProvider().tables,
  pipedrive: createPipedriveProvider().tables,
};

function quoteCell(cell: string): string {
  if (/[",\r\n]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

export function toExportCsv(
  provider: ConnectorProvider,
  table: string,
  rows: readonly ApiRow[],
  lookups: ExportLookups = {},
): string {
  const tables = TABLES[provider];
  const def = tables.find((entry) => entry.key === table);
  if (def === undefined) {
    throw new ConnectorError('bad_response', `Unknown ${provider} export table "${table}".`);
  }
  const lines: string[] = [def.headers.map(quoteCell).join(',')];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    lines.push(def.toCells(row, lookups).map(quoteCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}
