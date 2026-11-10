import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import styles from './Toast.module.css';

export type ToastTone = 'info' | 'success' | 'error';

export type ToastInput = {
  message: string;
  tone?: ToastTone;
  undo?: () => void | Promise<void>;
  durationMs?: number;
};

type ToastEntry = ToastInput & { id: number };

export type ToastApi = {
  show: (input: ToastInput) => number;
  dismiss: (id: number) => void;
};

const MAX_VISIBLE = 3;
const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) throw new Error('useToast must be used inside a ToastProvider');
  return api;
}

function ToastItem({ toast, onDismiss }: { toast: ToastEntry; onDismiss: (id: number) => void }) {
  const total = toast.durationMs ?? (toast.undo !== undefined ? 8000 : 5000);
  const remaining = useRef(total);
  const startedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const start = useCallback(() => {
    startedAt.current = Date.now();
    timer.current = setTimeout(() => onDismiss(toast.id), remaining.current);
  }, [onDismiss, toast.id]);
  const pause = useCallback(() => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
    remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
  }, []);

  useEffect(() => {
    start();
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [start]);

  const tone = toast.tone ?? 'info';
  return (
    <div
      className={`${styles.toast} ${styles[tone]} bc-enter`}
      onMouseEnter={pause}
      onMouseLeave={() => {
        if (timer.current === null) start();
      }}
      onFocus={pause}
      onBlur={() => {
        if (timer.current === null) start();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onDismiss(toast.id);
      }}
    >
      <span className={styles.message}>{toast.message}</span>
      <span className={styles.actions}>
        {toast.undo !== undefined ? (
          <button
            type="button"
            className={styles.action}
            onClick={() => {
              const undo = toast.undo;
              onDismiss(toast.id);
              void undo?.();
            }}
          >
            Undo
          </button>
        ) : null}
        <button type="button" className={`${styles.action} ${styles.close}`} aria-label="Close notification" onClick={() => onDismiss(toast.id)}>
          Close
        </button>
      </span>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);
  const show = useCallback((input: ToastInput) => {
    const id = nextId.current++;
    setToasts((all) => [...all, { ...input, id }]);
    return id;
  }, []);
  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  const visible = toasts.slice(-MAX_VISIBLE);
  const errors = visible.filter((t) => t.tone === 'error');
  const others = visible.filter((t) => t.tone !== 'error');

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className={styles.region} role="region" aria-label="Notifications">
        <div aria-live="polite">
          {others.map((t) => (
            <ToastItem key={t.id} toast={t} onDismiss={dismiss} />
          ))}
        </div>
        <div aria-live="assertive">
          {errors.map((t) => (
            <ToastItem key={t.id} toast={t} onDismiss={dismiss} />
          ))}
        </div>
      </div>
    </ToastContext.Provider>
  );
}
