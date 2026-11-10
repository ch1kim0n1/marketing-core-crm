import { BrandMark } from './BrandMark.tsx';
import type { BrandTone } from './BrandMark.tsx';

import styles from './Wordmark.module.css';

export type WordmarkProps = {
  withMark?: boolean;
  tone?: BrandTone;
};

export function Wordmark({ withMark = true, tone = 'light' }: WordmarkProps) {
  return (
    <span className={styles.wordmark} data-tone={tone}>
      {withMark ? <BrandMark size={20} tone={tone} /> : null}
      <span>Business Core</span>
    </span>
  );
}
