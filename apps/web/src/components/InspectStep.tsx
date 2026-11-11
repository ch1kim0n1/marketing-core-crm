'use client';

import { EvidenceList, MappingTable } from '@bc/ui';
import type { MappingTableRow } from '@bc/ui';

import type { RelationCandidate } from '../mocks/fixtures.ts';
import type { ProfileResponse, ProfileTableView } from '../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function RelationCandidateList({ candidates }: { candidates: RelationCandidate[] }) {
  if (candidates.length === 0) {
    return (
      <Text size="sm" color="secondary">
        No relation candidates found.
      </Text>
    );
  }
  return (
    <ul className="bc-stack">
      {candidates.map((candidate) => (
        <li key={`${candidate.source_column}-${candidate.target_table}`} className="bc-card">
          <div className="bc-row">
            <Text size="sm" weight="medium">
              {candidate.source_column}
            </Text>
            <Text size="sm" color="secondary">
              looks like a link to {candidate.target_table}.{candidate.target_column}
            </Text>
            <Text size="sm" color="secondary">
              confidence {percent(candidate.confidence)}
            </Text>
          </div>
          <EvidenceList items={candidate.evidence} />
        </li>
      ))}
    </ul>
  );
}

function TableInspector({ table }: { table: ProfileTableView }) {
  const rows: MappingTableRow[] = table.columns.map((column) => ({
    id: column.name,
    source: (
      <span>
        <Text size="sm" weight="medium">
          {column.name}
        </Text>
        <Text size="xs" color="secondary">
          null {percent(column.null_ratio)} · unique {percent(column.unique_ratio)}
        </Text>
      </span>
    ),
    target: (
      <Text size="sm" color={column.inferred_type === 'array' ? 'secondary' : 'primary'}>
        {column.inferred_type}
        {column.inferred_type === 'array' ? ' (cannot map)' : ''}
      </Text>
    ),
    status: column.inferred_type === 'array' ? 'skipped' : 'mapped',
    evidence: column.evidence,
  }));

  return (
    <section className="bc-card bc-stack" aria-label={`Table ${table.key}`}>
      <div className="bc-row">
        <Text size="md" weight="semibold">
          {table.key}
        </Text>
        <Text size="sm" color="secondary">
          {table.row_count} rows
        </Text>
        {table.key_candidates.length > 0 ? (
          <Text size="sm" color="secondary">
            key candidates: {table.key_candidates.join(', ')}
          </Text>
        ) : null}
      </div>
      <div className="bc-table-scroll">
        <MappingTable
          caption={`Columns in ${table.key}`}
          sourceHeader="Column"
          targetHeader="Detected type"
          rows={rows}
        />
      </div>
      <div className="bc-stack">
        <Text size="sm" weight="medium">
          Possible links
        </Text>
        <RelationCandidateList candidates={table.relation_candidates} />
      </div>
    </section>
  );
}

export function InspectStep({ profile, onContinue }: { profile: ProfileResponse; onContinue: () => void }) {
  const warnings = profile.warnings ?? [];

  return (
    <div className="bc-stack">
      {warnings.length > 0 ? (
        <div className="bc-alert bc-alert-warning" role="status">
          <Text size="sm" weight="medium">
            Heads up
          </Text>
          {warnings.map((warning) => (
            <Text key={warning} size="sm">
              {warning === 'ENCODING_NOT_UTF8'
                ? 'This file is not UTF-8 encoded. You will need to confirm the encoding on the next step.'
                : warning === 'ARRAY_NOT_SCALAR'
                  ? 'Some columns contain lists. Lists cannot be mapped to a single field and will be left out.'
                  : warning}
            </Text>
          ))}
        </div>
      ) : null}
      {profile.tables.length === 0 ? (
        <div className="bc-card">
          <Text size="md" color="secondary">
            No tables were found in this file.
          </Text>
        </div>
      ) : (
        profile.tables.map((table) => <TableInspector key={table.key} table={table} />)
      )}
      <div className="bc-row">
        <button type="button" className="bc-button" onClick={onContinue}>
          Continue to mapping
        </button>
      </div>
    </div>
  );
}
