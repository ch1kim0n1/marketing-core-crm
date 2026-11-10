import type { ReactNode } from 'react';

import styles from './Breadcrumbs.module.css';

export type Crumb = { label: string; href?: string };

export function Breadcrumbs({ items }: { items: readonly Crumb[] }) {
  // More than three items: keep the first and the last two, the rest becomes "...".
  const shown: Array<Crumb | 'more'> =
    items.length > 3 ? [items[0] as Crumb, 'more', ...items.slice(-2)] : [...items];
  return (
    <nav aria-label="Breadcrumb" className={styles.nav}>
      <ol className={styles.list}>
        {shown.map((item, index) => {
          if (item === 'more') {
            return (
              <li key="more" className={styles.item}>
                <span className={styles.more} title={items.slice(1, -2).map((c) => c.label).join(' / ')}>
                  ...
                </span>
              </li>
            );
          }
          const last = index === shown.length - 1;
          return (
            <li key={`${item.label}-${index}`} className={styles.item}>
              {last || item.href === undefined ? (
                <span className={last ? styles.current : undefined} aria-current={last ? 'page' : undefined}>
                  {item.label}
                </span>
              ) : (
                <a className={styles.link} href={item.href}>
                  {item.label}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export type PageHeaderProps = {
  title: string;
  breadcrumbs?: readonly Crumb[];
  description?: string;
  actions?: ReactNode;
};

export function PageHeader({ title, breadcrumbs, description, actions }: PageHeaderProps) {
  return (
    <header className={`${styles.header} bc-enter`}>
      {breadcrumbs !== undefined && breadcrumbs.length > 0 ? <Breadcrumbs items={breadcrumbs} /> : null}
      <div className={styles.row}>
        <div>
          <h1 className={styles.title}>{title}</h1>
          {description !== undefined ? <p className={styles.description}>{description}</p> : null}
        </div>
        {actions !== undefined ? <div className={styles.actions}>{actions}</div> : null}
      </div>
    </header>
  );
}
