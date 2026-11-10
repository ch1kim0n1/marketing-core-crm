import { useEffect, useRef, useState } from 'react';

import { copyText } from './copy.ts';
import styles from './CopyButton.module.css';

export type CopyButtonProps = {
  value: string;
  /** Accessible name, for example "Copy import id". */
  label: string;
  display?: 'icon' | 'text';
  onCopied?: () => void;
};

export function CopyButton({ value, label, display = 'icon', onCopied }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const handle = async () => {
    const ok = await copyText(value);
    if (!ok) return;
    setCopied(true);
    onCopied?.();
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <button type="button" className={`${styles.copy} ${copied ? styles.done : ''}`} onClick={() => void handle()} aria-label={label} title={label}>
        {display === 'icon' ? (
          copied ? (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 8.5l3.2 3.2L13 5" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
              <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
            </svg>
          )
        ) : (
          <span>{copied ? 'Copied' : 'Copy'}</span>
        )}
      </button>
      <span className={styles.sr} role="status" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </>
  );
}

export type ShortIdProps = { value: string; chars?: number };

// First characters of an id in the code font, with a copy button for the whole value.
export function ShortId({ value, chars = 8 }: ShortIdProps) {
  return (
    <span className={styles.short}>
      <span className={styles.code} title={value}>
        {value.slice(0, chars)}
      </span>
      <CopyButton value={value} label={`Copy ${value}`} />
    </span>
  );
}
