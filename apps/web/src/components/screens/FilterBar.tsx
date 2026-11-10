'use client';

import { useState } from 'react';
import type { FormEvent } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  OPERATORS,
  operatorByKey,
  type FilterRowDraft,
  type OperatorKey,
} from '../../lib/crm.ts';

let rowSequence = 0;

function newRowId(): string {
  rowSequence += 1;
  return `filter-row-${rowSequence}`;
}

export type FilterRow = FilterRowDraft & { id: string };

function rowSummary(row: FilterRow, fields: readonly { key: string; label: string }[]): string {
  const label = fields.find((field) => field.key === row.field)?.label ?? row.field;
  const operator = operatorByKey(row.operator);
  return operator.needsValue ? `${label} ${operator.label} ${row.value.trim()}` : `${label} ${operator.label}`;
}

// Quick filter bar above the workspace tables. Committed rows show as chips
// with a remove button; the draft row adds another condition. Every row is
// ANDed into the table filter by the parent.
export function FilterBar({
  fields,
  rows,
  onChange,
}: {
  fields: readonly { key: string; label: string }[];
  rows: readonly FilterRow[];
  onChange: (rows: FilterRow[]) => void;
}) {
  const [draftField, setDraftField] = useState('');
  const [draftOperator, setDraftOperator] = useState<OperatorKey>('equals');
  const [draftValue, setDraftValue] = useState('');

  const needsValue = operatorByKey(draftOperator).needsValue;
  const draftReady = draftField !== '' && (!needsValue || draftValue.trim() !== '');

  const addRow = () => {
    if (!draftReady) return;
    onChange([...rows, { id: newRowId(), field: draftField, operator: draftOperator, value: draftValue }]);
    setDraftValue('');
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    addRow();
  };

  return (
    <div className="bc-stack" aria-label="Table filters">
      {rows.length > 0 ? (
        <ul
          className="bc-row"
          aria-label="Active filters"
          style={{ gap: 'var(--t-spacing-2)', listStyle: 'none', margin: 0, padding: 0 }}
        >
          {rows.map((row) => (
            <li key={row.id}>
              <span
                className="bc-row"
                style={{
                  border: '1px solid var(--t-border-color-medium)',
                  borderRadius: 'var(--t-border-radius-md)',
                  gap: 'var(--t-spacing-2)',
                  padding: 'var(--t-spacing-1) var(--t-spacing-2)',
                }}
              >
                <Text size="sm">{rowSummary(row, fields)}</Text>
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  aria-label={`Remove filter ${rowSummary(row, fields)}`}
                  onClick={() => onChange(rows.filter((item) => item.id !== row.id))}
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <form className="bc-row" aria-label="Add a filter" onSubmit={onSubmit}>
        <select
          className="bc-select"
          aria-label="Filter field"
          value={draftField}
          onChange={(event) => setDraftField(event.target.value)}
        >
          <option value="">Field</option>
          {fields.map((field) => (
            <option key={field.key} value={field.key}>
              {field.label}
            </option>
          ))}
        </select>
        <select
          className="bc-select"
          aria-label="Filter operator"
          value={draftOperator}
          onChange={(event) => setDraftOperator(event.target.value as OperatorKey)}
        >
          {OPERATORS.map((operator) => (
            <option key={operator.key} value={operator.key}>
              {operator.label}
            </option>
          ))}
        </select>
        {needsValue ? (
          <input
            className="bc-input"
            aria-label="Filter value"
            value={draftValue}
            onChange={(event) => setDraftValue(event.target.value)}
            placeholder="Value"
          />
        ) : (
          <span className="bc-muted">
            <Text size="sm">No value needed</Text>
          </span>
        )}
        <button type="submit" className="bc-button bc-button-secondary" disabled={!draftReady}>
          Add filter
        </button>
      </form>
    </div>
  );
}
