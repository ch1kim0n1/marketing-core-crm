'use client';

import { Dialog, KbdCombo } from '@bc/brand';
import { useCallback, useEffect, useState } from 'react';

import {
  SHORTCUT_GROUP_LABELS,
  shortcutsInGroup,
} from '../../lib/shell/shortcuts.ts';
import type { ShortcutGroup } from '../../lib/shell/shortcuts.ts';

import styles from './shell.module.css';

export const SHORTCUTS_OPEN_EVENT = 'bc:shortcuts-open';

const GROUP_ORDER: ShortcutGroup[] = ['go', 'search', 'tables', 'general'];

// Keyboard shortcut sheet (#16). Opened with ? outside fields or the
// bc:shortcuts-open window event, which other lanes can dispatch too.
export function ShortcutSheet() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(SHORTCUTS_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SHORTCUTS_OPEN_EVENT, onOpen);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  return (
    <Dialog open={open} onClose={close} title="Keyboard shortcuts" size="md">
      <div className={styles.sheetScroll} tabIndex={0}>
        {GROUP_ORDER.map((group) => {
          const entries = shortcutsInGroup(group);
          if (entries.length === 0) return null;
          return (
            <section key={group} aria-label={SHORTCUT_GROUP_LABELS[group]}>
              <h3 className={styles.groupLabel}>{SHORTCUT_GROUP_LABELS[group]}</h3>
              {entries.map((entry) => (
                <div key={entry.id} className={styles.shortcutRow}>
                  <span>{entry.label}</span>
                  <KbdCombo keys={entry.keys} />
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}
