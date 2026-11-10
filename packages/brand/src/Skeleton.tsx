import type { ReactNode } from 'react';

import styles from './Skeleton.module.css';

export type SkeletonProps = { width?: number | string; height?: number | string; radius?: number | string };

export function Skeleton({ width = '100%', height = '1rem', radius }: SkeletonProps) {
  return (
    <span
      className={`${styles.block} bc-skeleton`}
      aria-hidden="true"
      style={{ width, height, ...(radius !== undefined ? { borderRadius: radius } : {}) }}
    />
  );
}

export function SkeletonText({ lines = 3 }: { lines?: number }) {
  return (
    <div className={styles.text} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={i === lines - 1 && lines > 1 ? '60%' : '100%'} />
      ))}
    </div>
  );
}

export function SkeletonRow({ cells = 4, as = 'div' }: { cells?: number; as?: 'div' | 'tr' }) {
  if (as === 'tr') {
    return (
      <tr aria-hidden="true">
        {Array.from({ length: cells }, (_, i) => (
          <td key={i} className={styles.cell}>
            <Skeleton />
          </td>
        ))}
      </tr>
    );
  }
  return (
    <div aria-hidden="true" style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: `repeat(${cells}, 1fr)` }}>
      {Array.from({ length: cells }, (_, i) => (
        <Skeleton key={i} />
      ))}
    </div>
  );
}

export function SkeletonCard() {
  return (
    <div className={styles.card} aria-hidden="true">
      <Skeleton width="40%" height="1.25rem" />
      <SkeletonText lines={2} />
    </div>
  );
}

// Wrap a group of skeletons so assistive tech hears one "Loading" instead of nothing.
export function SkeletonRegion({ children, label = 'Loading' }: { children: ReactNode; label?: string }) {
  return (
    <div role="status" aria-busy="true">
      <span className={styles.sr}>{label}</span>
      {children}
    </div>
  );
}
