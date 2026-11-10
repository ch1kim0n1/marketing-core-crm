'use client';

import { AppearanceControls } from '@bc/brand';
import { useRef } from 'react';

import { usePopup } from './usePopup.ts';
import styles from './shell.module.css';

// Appearance button (#18): opens a popover with the brand theme and text size
// controls. Changes apply locally right away; saving to the server is handled
// by the preferences sync in providers.
export function AppearanceMenu() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, rootRef } = usePopup(triggerRef);

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.iconButton}
        aria-expanded={open}
        aria-controls="bc-appearance-panel"
        onClick={() => setOpen(!open)}
      >
        Appearance
      </button>
      {open ? (
        <div id="bc-appearance-panel" className={styles.popover} role="region" aria-label="Appearance">
          <AppearanceControls />
        </div>
      ) : null}
    </div>
  );
}
