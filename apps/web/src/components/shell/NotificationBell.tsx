'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  BELL_LAST_SEEN_KEY,
  bellPollDelayMs,
  importStateLabel,
  newlyFinishedImports,
  timeAgo,
  unreadImportCount,
} from '../../lib/shell/bell.ts';
import type { ImportSummaryRow } from '../../lib/shell/bell.ts';
import { createApi, sessionHeaders } from '../../lib/api.ts';
import { extractApiError } from '../../lib/wizard.ts';

import { usePopup } from './usePopup.ts';
import styles from './shell.module.css';

const LIST_LIMIT = 10;

async function fetchImports(): Promise<ImportSummaryRow[]> {
  const api = createApi();
  const result = await api.GET('/v1/imports', {
    params: { query: { limit: LIST_LIMIT }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw extractApiError(result.error);
  return result.data.data as ImportSummaryRow[];
}

function readLastSeen(): string | null {
  try {
    return window.localStorage.getItem(BELL_LAST_SEEN_KEY);
  } catch {
    return null;
  }
}

function writeLastSeen(iso: string): void {
  try {
    window.localStorage.setItem(BELL_LAST_SEEN_KEY, iso);
  } catch {
    // Storage blocked: the badge simply keeps its last value.
  }
}

// Notification bell (#12): recent imports with a badge for jobs that finished
// or failed since the panel was last opened. Polls fast while the panel is
// open or a job is active, slow otherwise, and pauses on hidden tabs.
export function NotificationBell() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, close, rootRef } = usePopup(triggerRef);
  const [rows, setRows] = useState<ImportSummaryRow[]>([]);
  const [error, setError] = useState(false);
  const [unread, setUnread] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const openRef = useRef(open);
  const rowsRef = useRef(rows);
  const prevStates = useRef<Map<string, string> | null>(null);
  const firstFetch = useRef(true);

  openRef.current = open;
  rowsRef.current = rows;

  const refreshUnread = useCallback((list: ImportSummaryRow[]) => {
    setUnread(unreadImportCount(list, readLastSeen()));
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => void tick(), bellPollDelayMs(openRef.current, rowsRef.current));
    };

    const tick = async () => {
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) {
        schedule();
        return;
      }
      try {
        const list = await fetchImports();
        if (stopped) return;
        setError(false);
        if (firstFetch.current) {
          firstFetch.current = false;
          prevStates.current = new Map(list.map((row) => [row.id, row.state]));
        } else {
          const finished = newlyFinishedImports(prevStates.current ?? new Map(), list);
          prevStates.current = new Map(list.map((row) => [row.id, row.state]));
          if (finished.length > 0) {
            setAnnouncement(`Import finished: ${finished.join(', ')}`);
          }
        }
        setRows(list);
        refreshUnread(list);
      } catch {
        if (!stopped) setError(true);
      }
      schedule();
    };

    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    void tick();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshUnread]);

  const toggle = () => {
    if (open) {
      close();
      return;
    }
    setOpen(true);
    // Opening the panel marks everything seen, which clears the badge.
    const now = new Date().toISOString();
    writeLastSeen(now);
    setUnread(0);
    void fetchImports()
      .then((list) => {
        setRows(list);
        setError(false);
      })
      .catch(() => setError(true));
  };

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.iconButton}
        aria-expanded={open}
        aria-controls="bc-bell-panel"
        onClick={toggle}
      >
        <span className={styles.iconWrap}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 1.5a4 4 0 0 0-4 4v2.2L2.6 10.4A.8.8 0 0 0 3.3 12h9.4a.8.8 0 0 0 .7-1.6L12 7.7V5.5a4 4 0 0 0-4-4Zm-1.4 10.7a1.5 1.5 0 0 0 2.8 0"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
          {unread > 0 ? <span className={styles.badge}>{unread > 9 ? '9+' : unread}</span> : null}
        </span>
        <span className="bc-sr-only">Notifications</span>
      </button>
      <span className="bc-sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      {open ? (
        <div id="bc-bell-panel" className={styles.popover} role="region" aria-label="Imports">
          {error ? (
            <p className={styles.stateRow} role="alert">
              Imports are unavailable.{' '}
              <button
                type="button"
                className="bc-button bc-button-secondary"
                onClick={() => void fetchImports().then(setRows).catch(() => setError(true))}
              >
                Retry
              </button>
            </p>
          ) : null}
          {!error && rows.length === 0 ? (
            <p className={styles.stateRow}>Nothing running.</p>
          ) : null}
          {!error
            ? rows.map((row) => (
                <Link
                  key={row.id}
                  className={styles.popoverItem}
                  href={`/imports/${row.id}`}
                  onClick={close}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.filename}
                    </span>
                    <span className="bc-muted" style={{ fontSize: '0.75rem' }}>
                      {importStateLabel(row.state)} · {timeAgo(row.updated_at)}
                    </span>
                  </span>
                </Link>
              ))
            : null}
        </div>
      ) : null}
    </div>
  );
}
