import type { ReactNode } from 'react';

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
  return (
    <header className={styles.header}>
      <a className={styles.skipLink} href="#main">
        Skip to content
      </a>
      <div className={`${styles.row} bc-enter`}>
        <a className={styles.homeLink} href={homeHref} aria-label="Business Core home">
          <Wordmark tone="dark" />
        </a>
        {nav != null ? (
          <nav className={styles.nav} aria-label="Main">
            {nav}
          </nav>
        ) : null}
        {actions != null ? <div className={styles.actions}>{actions}</div> : null}
      </div>
    </header>
  );
}
