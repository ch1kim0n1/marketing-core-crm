'use client';

import type { ReactNode } from 'react';

import { Badge } from 'twenty-ui/src/primitives/data-display/Badge/Badge';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { EvidenceList } from './EvidenceList.tsx';
import styles from './MappingTable.module.css';

export type MappingTableRowStatus = 'mapped' | 'unresolved' | 'skipped';

export type MappingTableRow = {
  id: string;
  source: ReactNode;
  target: ReactNode;
  status?: MappingTableRowStatus;
  evidence?: string[];
  confidence?: number | null;
};

export type MappingTableProps = {
  caption: string;
  sourceHeader: string;
  targetHeader: string;
  rows: MappingTableRow[];
};

const STATUS_LABEL: Record<MappingTableRowStatus, string> = {
  mapped: 'Mapped',
  unresolved: 'Needs attention',
  skipped: 'Skipped',
};

export function MappingTable({ caption, sourceHeader, targetHeader, rows }: MappingTableProps) {
  return (
    <table className={styles.table}>
      <caption className={styles.caption}>{caption}</caption>
      <thead>
        <tr>
          <th scope="col" className={styles.header}>
            <Text size="sm" weight="medium" color="secondary">
              {sourceHeader}
            </Text>
          </th>
          <th scope="col" className={styles.header}>
            <Text size="sm" weight="medium" color="secondary">
              {targetHeader}
            </Text>
          </th>
          <th scope="col" className={styles.header}>
            <Text size="sm" weight="medium" color="secondary">
              Status
            </Text>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const status = row.status ?? 'mapped';
          return (
            <tr key={row.id} className={styles.row} data-status={status}>
              <td className={styles.cell}>
                {row.source}
                {row.evidence && row.evidence.length > 0 ? (
                  <EvidenceList items={row.evidence} />
                ) : null}
              </td>
              <td className={styles.cell}>{row.target}</td>
              <td className={styles.cell}>
                <span className={styles.statusCell}>
                  {typeof row.confidence === 'number' ? (
                    <Badge size="xs" color={row.confidence >= 0.8 ? 'primary' : 'secondary'}>
                      {Math.round(row.confidence * 100)}%
                    </Badge>
                  ) : null}
                  <Badge
                    size="xs"
                    color={status === 'unresolved' ? 'red' : status === 'skipped' ? 'secondary' : 'primary'}
                  >
                    {STATUS_LABEL[status]}
                  </Badge>
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
