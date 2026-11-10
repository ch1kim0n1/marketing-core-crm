import type { ReactNode } from 'react';

import styles from './SectionLabel.module.css';

export type SectionLabelProps = {
  children: ReactNode;
};

export function SectionLabel({ children }: SectionLabelProps) {
  return <span className={styles.label}>{children}</span>;
}
