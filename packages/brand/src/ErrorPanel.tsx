import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import buttons from './buttons.module.css';
import { copyText } from './copy.ts';
import styles from './ErrorPanel.module.css';

export type ErrorPanelProps = {
  title?: string;
  message: string;
  /** Request id, status and error code. Printed only as given, so never pass secrets. */
  details?: string;
  onRetry?: () => void;
  retryLabel?: string;
  children?: ReactNode;
};

export function ErrorPanel({
  title = 'Something went wrong',
  message,
  details,
  onRetry,
  retryLabel = 'Try again',
  children,
}: ErrorPanelProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copyDetails = async () => {
    const block = [title, message, details ?? '', new Date().toISOString()].filter((line) => line !== '').join('\n');
    if (await copyText(block)) {
      setCopied(true);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className={`${styles.panel} bc-enter`} role="alert">
      <p className={styles.title}>{title}</p>
      <p className={styles.message}>{message}</p>
      {children}
      <div className={styles.actions}>
        {onRetry !== undefined ? (
          <button type="button" className={`${buttons.btn} ${buttons.primary}`} onClick={onRetry}>
            {retryLabel}
          </button>
        ) : null}
        <button type="button" className={buttons.btn} onClick={() => void copyDetails()}>
          Copy details
        </button>
        <span className={buttons.srOnly} role="status" aria-live="polite">
          {copied ? 'Copied' : ''}
        </span>
        {copied ? <span aria-hidden="true">Copied</span> : null}
      </div>
    </div>
  );
}
