'use client';

import { Kbd } from '@bc/brand';
import Link from 'next/link';
import { useId, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';

import { recordSubtitle, recordTitle, useRecordSearch } from '../../lib/shell/search.ts';
import type { RecordGroup } from '../../lib/shell/search.ts';

import styles from './shell.module.css';

type FlatOption = {
  recordId: string;
  href: string;
  label: string;
  sub: string;
};

function flatten(groups: RecordGroup[]): FlatOption[] {
  const options: FlatOption[] = [];
  for (const group of groups) {
    for (const record of group.rows) {
      options.push({
        recordId: record.id,
        href: `/workspace?record=${encodeURIComponent(record.id)}`,
        label: recordTitle(record),
        sub: recordSubtitle(record, group.typeKey) || group.label,
      });
    }
  }
  return options;
}

// Header quick search (#9): a combobox that queries contacts and companies and
// opens the record in the workspace on Enter.
export function QuickSearch() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const { status, groups, retry } = useRecordSearch(query);

  const options = flatten(groups);
  const showPanel = open && query.trim().length >= 2;
  const clamped = Math.min(active, Math.max(options.length - 1, 0));
  const activeOption = options[clamped];

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (options.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActive((value) => (value + delta + options.length) % options.length);
      return;
    }
    if (event.key === 'Enter') {
      if (activeOption) {
        event.preventDefault();
        document.getElementById(`bc-qs-opt-${activeOption.recordId}`)?.click();
        setOpen(false);
      }
      return;
    }
    if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!rootRef.current?.contains(event.relatedTarget as Node)) setOpen(false);
  };

  return (
    <div ref={rootRef} className={styles.search} onBlur={onBlur}>
      <div className={styles.searchBox}>
        <input
          id="bc-quick-search"
          className={styles.searchInput}
          type="search"
          role="combobox"
          aria-expanded={showPanel}
          aria-controls={listId}
          aria-activedescendant={
            showPanel && activeOption ? `bc-qs-opt-${activeOption.recordId}` : undefined
          }
          aria-autocomplete="list"
          aria-label="Search all records"
          placeholder="Search all records"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          onFocus={() => setOpen(true)}
        />
        <span className={styles.searchKbd} aria-hidden="true">
          <Kbd>/</Kbd>
        </span>
      </div>
      {showPanel ? (
        <div id={listId} className={styles.panel} role="listbox" aria-label="Search results">
          {status === 'loading' || status === 'idle' ? (
            <p className={styles.stateRow}>Searching…</p>
          ) : null}
          {status === 'error' ? (
            <div className={`${styles.stateRow} ${styles.stateRowError}`} role="alert">
              <span>Search is unavailable. Try again.</span>
              <button type="button" className="bc-button bc-button-secondary" onClick={retry}>
                Retry
              </button>
            </div>
          ) : null}
          {status === 'empty' ? <p className={styles.stateRow}>No matches</p> : null}
          {groups.map((group) => (
            <div key={group.typeKey} role="group" aria-label={group.label} className={styles.group}>
              <p className={styles.groupLabel}>{group.label}</p>
              {group.rows.map((record) => {
                const isActive = activeOption?.recordId === record.id;
                const sub = recordSubtitle(record, group.typeKey);
                return (
                  <Link
                    key={record.id}
                    id={`bc-qs-opt-${record.id}`}
                    href={`/workspace?record=${encodeURIComponent(record.id)}`}
                    role="option"
                    aria-selected={isActive}
                    className={`${styles.option} ${isActive ? styles.optionActive : ''}`}
                    onClick={() => setOpen(false)}
                  >
                    <span className={styles.optionLabel}>{recordTitle(record)}</span>
                    {sub ? <span className={styles.optionSub}>{sub}</span> : null}
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
