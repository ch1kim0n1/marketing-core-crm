'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';

import {
  SHORTCUTS_OPEN_EVENT,
} from './ShortcutSheet.tsx';
import { PALETTE_OPEN_EVENT } from './CommandPalette.tsx';
import {
  createChordMatcher,
  isEditableTarget,
  SHORTCUTS,
} from '../../lib/shell/shortcuts.ts';

import styles from './shell.module.css';

function openPalette(): void {
  window.dispatchEvent(new CustomEvent(PALETTE_OPEN_EVENT));
}

function openShortcuts(): void {
  window.dispatchEvent(new CustomEvent(SHORTCUTS_OPEN_EVENT));
}

function focusQuickSearch(): void {
  document.getElementById('bc-quick-search')?.focus();
}

// Global shell keys (#4, #9, #16): Mod+K palette, ? shortcut sheet, / quick
// search and the G-then-key "go to" chords. Everything is ignored inside
// editable fields and while a modal dialog is open.
export function ShellHotkeys() {
  const chordMatcher = useRef(createChordMatcher());

  useEffect(() => {
    const matcher = chordMatcher.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isEditableTarget(event.target)) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key;

      if (mod) {
        if (key.toLowerCase() === 'k') {
          event.preventDefault();
          if (document.querySelector('dialog[open]')) return;
          openPalette();
        }
        return;
      }
      if (event.altKey || event.shiftKey && key.length > 1) return;
      if (document.querySelector('dialog[open]')) {
        matcher.reset();
        return;
      }
      if (key === '?') {
        event.preventDefault();
        openShortcuts();
        return;
      }
      if (key === '/') {
        event.preventDefault();
        focusQuickSearch();
        return;
      }
      const match = matcher.feed(key);
      if (match?.href) {
        const link = document.querySelector<HTMLElement>(`a[data-shell-nav="${match.id}"]`);
        if (link) link.click();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Hidden links give chord navigation real Next.js client-side routing.
  const goEntries = SHORTCUTS.filter((entry) => entry.chord && entry.href);
  return (
    <nav className={styles.hiddenNav}>
      {goEntries.map((entry) => (
        <Link key={entry.id} href={entry.href!} data-shell-nav={entry.id} tabIndex={-1}>
          {entry.label}
        </Link>
      ))}
    </nav>
  );
}
