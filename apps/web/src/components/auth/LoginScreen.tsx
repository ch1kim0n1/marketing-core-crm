'use client';

import { Wordmark } from '@bc/brand';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';

import { startSignIn } from '../../lib/auth/oidc.ts';

import styles from './auth.module.css';

// Plain messages for callback failures. The raw provider error is never
// shown; it can carry details that do not help the person.
function errorMessage(code: string | null): string | null {
  if (code === null) return null;
  if (code === 'state') return 'The sign-in response did not match. Try again.';
  if (code === 'denied') return 'Sign-in did not finish. Try again.';
  if (code === 'unreachable') return 'Could not reach the sign-in service. Try again.';
  return 'Sign-in failed. Try again.';
}

export function LoginScreen() {
  const searchParams = useSearchParams();
  const next = searchParams.get('next');
  const error = errorMessage(searchParams.get('error'));
  const [pending, setPending] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const signIn = async () => {
    setPending(true);
    setStartError(null);
    try {
      await startSignIn(next !== null && next.startsWith('/') ? next : '/');
    } catch {
      setStartError('Could not start sign-in. Check your connection and try again.');
      setPending(false);
    }
  };

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="bc-login-title">
        <Wordmark />
        <h1 className={styles.title} id="bc-login-title">
          Sign in to Business Core
        </h1>
        <p className={styles.lede}>Use your work account to open your workspace.</p>
        {error !== null ? (
          <p className="bc-alert bc-alert-error" role="alert">
            {error}
          </p>
        ) : null}
        {startError !== null ? (
          <p className="bc-alert bc-alert-error" role="alert">
            {startError}
          </p>
        ) : null}
        <div className={styles.actions}>
          <button
            type="button"
            className="bc-button"
            autoFocus
            disabled={pending}
            onClick={() => void signIn()}
          >
            {pending ? 'Opening sign-in…' : 'Sign in'}
          </button>
        </div>
      </section>
    </main>
  );
}
