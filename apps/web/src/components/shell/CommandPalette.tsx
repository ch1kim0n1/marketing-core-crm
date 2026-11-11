'use client';

import { Dialog, KbdCombo, copyText, setAppearance, useAppearance } from '@bc/brand';
import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { filterPaletteItems, pushPaletteRecent, readPaletteRecents } from '../../lib/shell/palette.ts';
import { SHORTCUTS, shortcutById } from '../../lib/shell/shortcuts.ts';
import { recordSubtitle, recordTitle, useRecordSearch } from '../../lib/shell/search.ts';

import styles from './shell.module.css';

export const PALETTE_OPEN_EVENT = 'bc:palette-open';

type PaletteAction = {
  id: string;
  label: string;
  keys?: readonly string[];
  href?: string;
  run?: () => void;
};

type PaletteRow =
  | { kind: 'action'; action: PaletteAction }
  | { kind: 'record'; id: string; href: string; label: string; sub: string };

function nextTextSize(current: 'normal' | 'large' | 'xlarge', bigger: boolean): 'normal' | 'large' | 'xlarge' {
  if (bigger) return current === 'normal' ? 'large' : 'xlarge';
  return current === 'xlarge' ? 'large' : 'normal';
}

// Command palette (#4), opened with Mod+K (dispatched as bc:palette-open) or
// the window event itself.
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [recents, setRecents] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const listId = useId();
  const appearance = useAppearance();
  const search = useRecordSearch(query, open);

  useEffect(() => {
    const onOpen = () => {
      setRecents(readPaletteRecents());
      setQuery('');
      setActive(0);
      setCopied(false);
      setOpen(true);
    };
    window.addEventListener(PALETTE_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(PALETTE_OPEN_EVENT, onOpen);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = SHORTCUTS.filter((entry) => entry.href && entry.chord).map(
      (entry) => ({
        id: entry.id,
        label: entry.label,
        keys: entry.keys,
        href: entry.href,
      }),
    );
    list.push(
      { id: 'new-import', label: 'Start a new import', href: '/' },
      { id: 'go-setup', label: 'Set up my CRM in one click', href: '/setup' },
      { id: 'go-playbooks', label: 'Go to Playbooks', href: '/playbooks' },
      { id: 'go-approvals', label: 'Go to Approvals', href: '/approvals' },
      { id: 'go-overview', label: 'Go to Overview', href: '/overview' },
      { id: 'go-readiness', label: 'Go to Readiness', href: '/readiness' },
      {
        id: 'replay-tour',
        label: 'Replay the tour',
        run: () => window.dispatchEvent(new CustomEvent('bc:replay-tour')),
      },
      {
        id: 'show-shortcuts',
        label: 'Show keyboard shortcuts',
        keys: shortcutById('shortcut-sheet')?.keys,
        run: () => window.dispatchEvent(new CustomEvent('bc:shortcuts-open')),
      },
      {
        id: 'toggle-theme',
        label:
          appearance.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
        run: () => setAppearance({ theme: appearance.theme === 'dark' ? 'light' : 'dark' }),
      },
      {
        id: 'text-bigger',
        label: 'Make text bigger',
        run: () => setAppearance({ textSize: nextTextSize(appearance.textSize, true) }),
      },
      {
        id: 'text-smaller',
        label: 'Make text smaller',
        run: () => setAppearance({ textSize: nextTextSize(appearance.textSize, false) }),
      },
      {
        id: 'copy-link',
        label: copied ? 'Workspace link copied' : 'Copy workspace link',
        run: () => {
          void copyText(`${window.location.origin}/workspace`).then((ok) => {
            if (ok) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            }
          });
        },
      },
      {
        id: 'focus-search',
        label: 'Search records',
        keys: shortcutById('search-records')?.keys,
        run: () => {
          // Focus after the dialog closes and restores focus to its opener.
          requestAnimationFrame(() => document.getElementById('bc-quick-search')?.focus());
        },
      },
    );
    return list;
  }, [open, appearance.theme, appearance.textSize, copied]);

  const filteredActions = useMemo(() => filterPaletteItems(actions, query), [actions, query]);

  const rows = useMemo<PaletteRow[]>(() => {
    const result: PaletteRow[] = [];
    const q = query.trim();
    if (q === '') {
      for (const id of recents) {
        const action = actions.find((item) => item.id === id);
        if (action) result.push({ kind: 'action', action });
      }
    }
    for (const action of filteredActions) {
      if (q === '' && recents.includes(action.id)) continue;
      result.push({ kind: 'action', action });
    }
    for (const group of search.groups) {
      for (const record of group.rows) {
        result.push({
          kind: 'record',
          id: record.id,
          href: `/workspace?record=${encodeURIComponent(record.id)}`,
          label: recordTitle(record),
          sub: recordSubtitle(record, group.typeKey) || group.label,
        });
      }
    }
    return result;
  }, [actions, filteredActions, query, recents, search.groups]);

  const clamped = rows.length === 0 ? 0 : Math.min(active, rows.length - 1);
  const firstRecordIndex = rows.findIndex((row) => row.kind === 'record');

  const runAction = (action: PaletteAction) => {
    setRecents(pushPaletteRecent(action.id));
    action.run?.();
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (rows.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActive((value) => (value + delta + rows.length) % rows.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // Click the rendered row so links navigate through Next.js and buttons
      // run their action, exactly like a pointer click.
      document.getElementById(`bc-pal-row-${clamped}`)?.click();
      return;
    }
    if (event.key === 'Escape') {
      close();
    }
  };

  const renderRow = (row: PaletteRow, index: number) => {
    const isActive = index === clamped;
    const cls = `${styles.option} ${isActive ? styles.optionActive : ''}`;
    const id = `bc-pal-row-${index}`;
    if (row.kind === 'record') {
      return (
        <Link
          key={`record-${row.id}`}
          id={id}
          href={row.href}
          role="option"
          aria-selected={isActive}
          className={cls}
          onClick={close}
        >
          <span className={styles.optionLabel}>{row.label}</span>
          <span className={styles.optionSub}>{row.sub}</span>
        </Link>
      );
    }
    const action = row.action;
    const content = (
      <>
        <span className={styles.optionLabel}>{action.label}</span>
        <span className={styles.optionKeys}>
          {action.keys ? <KbdCombo keys={action.keys} /> : null}
        </span>
      </>
    );
    if (action.href) {
      return (
        <Link
          key={action.id}
          id={id}
          href={action.href}
          role="option"
          aria-selected={isActive}
          className={cls}
          onClick={() => {
            setRecents(pushPaletteRecent(action.id));
            setOpen(false);
          }}
        >
          {content}
        </Link>
      );
    }
    return (
      <button
        key={action.id}
        id={id}
        type="button"
        role="option"
        aria-selected={isActive}
        className={cls}
        onClick={() => runAction(action)}
      >
        {content}
      </button>
    );
  };

  return (
    <Dialog open={open} onClose={close} title="Command palette" size="lg">
      <input
        className={`bc-input ${styles.paletteInput}`}
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={rows.length > 0 ? `bc-pal-row-${clamped}` : undefined}
        aria-autocomplete="list"
        aria-label="Filter commands"
        placeholder="Type a command or record name"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
        data-autofocus
      />
      <div id={listId} className={styles.paletteList} role="listbox" aria-label="Commands">
        {rows.length === 0 ? <p className={styles.stateRow}>No matches</p> : null}
        {firstRecordIndex === -1
          ? rows.map(renderRow)
          : rows.slice(0, firstRecordIndex).map(renderRow)}
        {firstRecordIndex !== -1 ? (
          <>
            <p className={styles.groupLabel} role="presentation">
              Records
            </p>
            {rows.slice(firstRecordIndex).map((row, offset) =>
              renderRow(row, firstRecordIndex + offset),
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
