'use client';

import { useEffect, useRef, useState } from 'react';

import type { TableDensity } from '../../lib/screens/tablePrefs.ts';

// Column visibility popover plus the density switch for the workspace
// tables. The first field (usually Name) is always on and cannot be
// unchecked. State lives in the parent so it can be saved with the table.
export function TableControls({
  fields,
  visibleColumns,
  density,
  customized,
  onColumnsChange,
  onDensityChange,
  onReset,
}: {
  fields: readonly { key: string; label: string }[];
  visibleColumns: readonly string[];
  density: TableDensity;
  customized: boolean;
  onColumnsChange: (columns: string[]) => void;
  onDensityChange: (density: TableDensity) => void;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggleColumn = (key: string, checked: boolean) => {
    const next = checked
      ? [...visibleColumns, key]
      : visibleColumns.filter((item) => item !== key);
    onColumnsChange(next);
  };

  return (
    <div className="bc-row" ref={wrapRef} style={{ position: 'relative' }}>
      <button
        type="button"
        className="bc-button bc-button-secondary"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        Columns
      </button>
      {open ? (
        <div
          role="group"
          aria-label="Choose columns"
          className="bc-card"
          style={{
            position: 'absolute',
            insetBlockStart: '100%',
            insetInlineStart: 0,
            zIndex: 20,
            padding: 'var(--t-spacing-3)',
            minInlineSize: '12rem',
          }}
        >
          <div className="bc-stack" style={{ gap: 'var(--t-spacing-2)' }}>
            {fields.map((field, index) => (
              <label key={field.key} className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
                <input
                  type="checkbox"
                  checked={visibleColumns.includes(field.key)}
                  disabled={index === 0}
                  onChange={(event) => toggleColumn(field.key, event.target.checked)}
                />
                <span>
                  {field.label}
                  {index === 0 ? <span className="bc-sr-only"> (always shown)</span> : null}
                </span>
              </label>
            ))}
            <div className="bc-row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="bc-button bc-button-secondary" onClick={onReset}>
                Reset
              </button>
              <button type="button" className="bc-button bc-button-secondary" onClick={() => setOpen(false)}>
                Done
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <label className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
        <span className="bc-muted">Density</span>
        <select
          className="bc-select"
          aria-label="Table density"
          value={density}
          onChange={(event) => onDensityChange(event.target.value === 'compact' ? 'compact' : 'comfortable')}
        >
          <option value="comfortable">Comfortable</option>
          <option value="compact">Compact</option>
        </select>
      </label>

      {customized ? (
        <button type="button" className="bc-button bc-button-secondary" onClick={onReset}>
          Reset table
        </button>
      ) : null}
    </div>
  );
}
