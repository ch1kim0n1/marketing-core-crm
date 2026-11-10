import type { ReactNode } from 'react';

import styles from './EmptyState.module.css';

export type EmptyStateProps = {
  icon?: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  live?: boolean;
};

export function EmptyState({ icon, title, description, action, live = false }: EmptyStateProps) {
  return (
    <div className={`${styles.empty} bc-enter`} role={live ? 'status' : undefined}>
      {icon != null ? (
        <div className={styles.icon} aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <p className={styles.title}>{title}</p>
      <p className={styles.description}>{description}</p>
      {action != null ? <div className={styles.action}>{action}</div> : null}
    </div>
  );
}
