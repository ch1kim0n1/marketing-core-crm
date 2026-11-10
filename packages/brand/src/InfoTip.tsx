import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import styles from './InfoTip.module.css';

export type InfoTipProps = { label: string; children: ReactNode };

// A small "?" next to jargon. Click or Enter opens a short explanation. Hover alone does not,
// so it works on touch screens. Esc or a click outside closes it. It never traps focus.
export function InfoTip({ label, children }: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (wrap.current !== null && !wrap.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <span className={styles.wrap} ref={wrap}>
      <button
        type="button"
        className={styles.button}
        aria-label={`What is ${label}?`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
      >
        ?
      </button>
      {open ? (
        <span id={id} role="note" className={`${styles.pop} bc-enter`}>
          {children}
        </span>
      ) : null}
    </span>
  );
}
