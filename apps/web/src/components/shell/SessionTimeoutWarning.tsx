'use client';

import { Dialog } from '@bc/brand';
import { useEffect, useRef, useState } from 'react';

import {
  formatRemaining,
  levelMessage,
  refreshSessionExpiry,
  remainingLevel,
  sessionExpiryMs,
} from '../../lib/shell/session.ts';

import styles from './shell.module.css';

const TICK_MS = 1_000;

// Session expiry warning (#21). Shows a non-blocking banner five minutes
// before the session ends and a dialog once it has ended. The countdown text
// updates every second; the polite live region only speaks at the five, two
// and one minute marks and at the end.
export function SessionTimeoutWarning() {
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [ended, setEnded] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const lastLevel = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void sessionExpiryMs().then((ms) => {
      if (!cancelled && ms !== null) setExpiresAt(ms);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (expiresAt === null || ended) return;
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [expiresAt, ended]);

  const remaining = expiresAt === null ? null : expiresAt - now;
  const level = remaining === null ? null : remainingLevel(remaining);
  const showBanner = level !== null && level > 0;

  useEffect(() => {
    if (level === null) return;
    // Announce only when crossing into a new, lower threshold.
    if (lastLevel.current === null || level < lastLevel.current) {
      lastLevel.current = level;
      setAnnouncement(levelMessage(level));
    } else {
      lastLevel.current = level;
    }
    if (level === 0) setEnded(true);
  }, [level]);

  const staySignedIn = () => {
    void refreshSessionExpiry().then((ms) => {
      if (ms === null) {
        setEnded(true);
        return;
      }
      setExpiresAt(ms);
      setNow(Date.now());
      lastLevel.current = null;
    });
  };

  if (expiresAt === null && !ended) return null;

  return (
    <>
      <span className="bc-sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      {showBanner ? (
        <div className={styles.sessionBanner}>
          <span>Your session ends in {formatRemaining(remaining ?? 0)}.</span>
          <button type="button" className="bc-button" onClick={staySignedIn}>
            Stay signed in
          </button>
        </div>
      ) : null}
      <Dialog
        open={ended}
        onClose={() => {}}
        title="Your session ended"
        description="Sign in again to keep working."
        footer={
          <button
            type="button"
            className="bc-button"
            onClick={() => window.location.reload()}
          >
            Sign in again
          </button>
        }
      />
    </>
  );
}
