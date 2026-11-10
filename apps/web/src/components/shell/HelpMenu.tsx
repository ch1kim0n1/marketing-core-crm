'use client';

import { InfoTip } from '@bc/brand';
import Link from 'next/link';
import { useRef } from 'react';

import { SHORTCUTS_OPEN_EVENT } from './ShortcutSheet.tsx';
import { usePopup } from './usePopup.ts';
import styles from './shell.module.css';

// Header Help menu (#18): tour replay, shortcut sheet, sample CSV, a plain
// explanation of mappings and a link to the activity log.
export function HelpMenu() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, close, rootRef } = usePopup(triggerRef);

  const dispatch = (name: string) => {
    window.dispatchEvent(new CustomEvent(name));
    close();
  };

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.iconButton}
        aria-expanded={open}
        aria-controls="bc-help-panel"
        onClick={() => setOpen(!open)}
      >
        Help
      </button>
      {open ? (
        <div id="bc-help-panel" className={styles.popover} role="region" aria-label="Help">
          <button
            type="button"
            className={styles.popoverItem}
            onClick={() => dispatch('bc:replay-tour')}
          >
            Replay the tour
          </button>
          <button
            type="button"
            className={styles.popoverItem}
            onClick={() => dispatch(SHORTCUTS_OPEN_EVENT)}
          >
            Keyboard shortcuts
          </button>
          <a
            className={styles.popoverItem}
            href="/samples/contacts-sample.csv"
            download
            onClick={close}
          >
            Download a sample CSV
          </a>
          <div className={styles.popoverItem} style={{ cursor: 'default' }}>
            <span>What is a mapping?</span>
            <InfoTip label="a mapping">
              A mapping tells the importer which column in your file becomes which field on a
              record, like matching the Email column to the contact email field.
            </InfoTip>
          </div>
          <Link className={styles.popoverItem} href="/settings" onClick={close}>
            Open the activity log
          </Link>
        </div>
      ) : null}
    </div>
  );
}
