'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';

import { Wordmark } from './Wordmark.tsx';

import styles from './AppHeader.module.css';

/**
 * Class for anchors placed inside the AppHeader nav. Apply it to caller-owned
 * links so they pick up the dark header link styles.
 */
export const appHeaderLinkClass = 'bc-app-header-link';

export type AppHeaderProps = {
  nav?: ReactNode;
  actions?: ReactNode;
  homeHref?: string;
};

export function AppHeader({ nav, actions, homeHref = '/' }: AppHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sheetId = useId();

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen]);

  const closeMenu = (returnFocus: boolean) => {
    setMenuOpen(false);
    if (returnFocus) menuButtonRef.current?.focus();
  };

  const onSheetClick = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('a') !== null) setMenuOpen(false);
  };

  return (
    <header className={styles.header}>
      <a className={styles.skipLink} href="#main">
        Skip to content
      </a>
      <div className={`${styles.row} bc-enter`}>
        <a className={styles.homeLink} href={homeHref} aria-label="Business Core home">
          <Wordmark tone="dark" />
        </a>
        {nav != null || actions != null ? (
          <>
            <button
              ref={menuButtonRef}
              type="button"
              className={styles.menuButton}
              aria-expanded={menuOpen}
              aria-controls={sheetId}
              onClick={() => setMenuOpen((value) => !value)}
            >
              Menu
            </button>
            <div className={styles.flow} id={sheetId} data-open={menuOpen} onClick={onSheetClick}>
              <button
                type="button"
                className={styles.sheetClose}
                onClick={() => closeMenu(true)}
              >
                Close menu
              </button>
              {nav != null ? (
                <nav className={styles.nav} aria-label="Main">
                  {nav}
                </nav>
              ) : null}
              {actions != null ? <div className={styles.actions}>{actions}</div> : null}
            </div>
          </>
        ) : null}
      </div>
    </header>
  );
}
