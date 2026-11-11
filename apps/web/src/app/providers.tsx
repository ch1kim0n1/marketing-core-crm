'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { appearanceInitScript, setAppearance, subscribeAppearance, ToastProvider } from '@bc/brand';
import type { AppearanceState } from '@bc/brand';

import { AuthGate } from '../components/auth/AuthGate.tsx';
import { Tour } from '../components/tour/Tour.tsx';
import { API_MOCK_MODE } from '../lib/api.ts';
import { getAuthMode } from '../lib/auth/config.ts';
import { mswReadyPromise } from '../lib/msw-ready.ts';
import { patchPreferences, PreferencesProvider, usePreferences } from '../lib/preferences.ts';

const MswLoader = dynamic(() => import('../components/MswLoader.tsx').then((mod) => mod.MswLoader), { ssr: false });

const APPEARANCE_PATCH_DELAY_MS = 400;

// Keeps the server copy of theme and text size in step with local choices.
// Server values are applied once when preferences load, unless the person
// already changed something locally. Local storage always keeps the choice,
// even when the PATCH fails.
function AppearanceSync() {
  const { prefs } = usePreferences();
  const dirty = useRef(false);
  const syncing = useRef(false);
  const appliedKey = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return subscribeAppearance((state: AppearanceState) => {
      if (syncing.current) return;
      dirty.current = true;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void patchPreferences({ theme: state.theme, text_size: state.textSize }).catch(
          (error: unknown) => {
            console.warn('Could not save appearance settings.', error);
          },
        );
      }, APPEARANCE_PATCH_DELAY_MS);
    });
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  useEffect(() => {
    if (prefs === null || dirty.current) return;
    const patch: Partial<AppearanceState> = {};
    if (prefs.theme === 'light' || prefs.theme === 'dark') patch.theme = prefs.theme;
    if (prefs.text_size === 'normal' || prefs.text_size === 'large' || prefs.text_size === 'xlarge') {
      patch.textSize = prefs.text_size;
    }
    if (patch.theme === undefined && patch.textSize === undefined) return;
    const key = `${patch.theme ?? ''}|${patch.textSize ?? ''}`;
    if (appliedKey.current === key) return;
    appliedKey.current = key;
    syncing.current = true;
    setAppearance(patch);
    syncing.current = false;
  }, [prefs]);

  return null;
}

// Preferences and the tour need a signed-in person with a chosen workspace. AuthGate renders its
// children only once that is true, so they live inside it; the sign-in pages are shown without
// them, because there is no token to call the API with yet.
function SignedInShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // Sign-in pages and the invite page have no workspace yet, so preferences
  // and the tour stay off there.
  const noWorkspace =
    pathname === '/login' ||
    pathname === '/invite' ||
    pathname.startsWith('/auth/callback');
  if (noWorkspace && getAuthMode() === 'oidc') return <>{children}</>;
  return (
    <PreferencesProvider>
      <AppearanceSync />
      {children}
      <Tour />
    </PreferencesProvider>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  const [mswReady, setMswReady] = useState(!API_MOCK_MODE);

  useEffect(() => {
    if (API_MOCK_MODE) void mswReadyPromise.then(() => setMswReady(true));
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      {/* First element in the body so the saved theme applies before first
          paint. Rendered here because the brand barrel is client-only. */}
      <script dangerouslySetInnerHTML={{ __html: appearanceInitScript }} />
      <MswLoader />
      {mswReady ? (
        <ToastProvider>
          <AuthGate>
            <SignedInShell>{children}</SignedInShell>
          </AuthGate>
        </ToastProvider>
      ) : null}
    </QueryClientProvider>
  );
}
