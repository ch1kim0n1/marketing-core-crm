import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

import styles from './Dialog.module.css';

export type DialogProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
};

// Modal built on the native dialog element. Esc and a click on the backdrop call onClose.
// Focus moves to the first element marked data-autofocus (or the first focusable one) when
// it opens and goes back to whatever was focused before when it closes.
export function Dialog({ open, onClose, title, description, children, footer, size = 'md' }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (open && !el.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      el.showModal();
      const target =
        el.querySelector<HTMLElement>('[data-autofocus]') ??
        el.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      target?.focus();
    } else if (!open && el.open) {
      el.close();
      opener.current?.focus();
      opener.current = null;
    }
  }, [open]);

  useEffect(
    () => () => {
      const el = ref.current;
      if (el?.open) el.close();
    },
    [],
  );

  return (
    <dialog
      ref={ref}
      className={`${styles.dialog} ${styles[size]}`}
      aria-labelledby={titleId}
      aria-describedby={description !== undefined ? descId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {open ? (
        <div className={`${styles.panel} bc-enter`}>
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          {description !== undefined ? (
            <p id={descId} className={styles.description}>
              {description}
            </p>
          ) : null}
          {children !== undefined ? <div className={styles.body}>{children}</div> : null}
          {footer !== undefined ? <div className={styles.footer}>{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}
