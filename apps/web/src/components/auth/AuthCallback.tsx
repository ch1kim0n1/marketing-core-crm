'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { handleAuthCallback } from '../../lib/auth/oidc.ts';

import styles from './auth.module.css';

// Landing page for the OIDC redirect. Verifies state, swaps the code for a
// token and sends the person back to the page they started from.
export function AuthCallback() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const search = new URLSearchParams();
    for (const key of ['code', 'state', 'error', 'error_description']) {
      const value = searchParams.get(key);
      if (value !== null) search.set(key, value);
    }
    // Strip code and state from the address bar before anything else happens.
    window.history.replaceState({}, '', '/auth/callback');
    void handleAuthCallback(search).then((result) => {
      if (result.ok) {
        router.replace(result.returnTo);
      } else {
        setError({ code: result.code, message: result.message });
      }
    });
  }, [router, searchParams]);

  if (error !== null) {
    return (
      <main className={styles.page}>
        <section className={styles.card} aria-labelledby="bc-callback-error">
          <h1 className={styles.title} id="bc-callback-error">
            Sign-in did not finish
          </h1>
          <p className="bc-alert bc-alert-error" role="alert">
            {error.message}
          </p>
          <div className={styles.actions}>
            <a className="bc-button" href={`/login?error=${error.code}`}>
              Try again
            </a>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="bc-callback-status">
        <h1 className={styles.title} id="bc-callback-status">
          Finishing sign-in
        </h1>
        <p className={styles.lede} role="status">
          One moment.
        </p>
      </section>
    </main>
  );
}
