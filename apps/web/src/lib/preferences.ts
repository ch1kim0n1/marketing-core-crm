import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import type { components } from '@bc/contracts';

import { createApi, sessionHeaders } from './api.ts';
import { extractApiError } from './wizard.ts';

export type Preferences = components['schemas']['Preferences'];
export type PreferencesPatch = components['schemas']['PreferencesPatch'];

export type PreferencesStatus = 'loading' | 'ready' | 'error';

export type PreferencesContextValue = {
  status: PreferencesStatus;
  prefs: Preferences | null;
  setTourSeen: (seen: boolean) => void;
  retry: () => void;
};

// One background retry after a failed save, then the local choice stands for
// this page load.
const SAVE_RETRY_DELAY_MS = 2500;

export async function getPreferences(): Promise<Preferences> {
  const api = createApi();
  const result = await api.GET('/v1/me/preferences', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw extractApiError(result.error);
  return result.data.data;
}

export async function patchPreferences(patch: PreferencesPatch): Promise<Preferences> {
  const api = createApi();
  const result = await api.PATCH('/v1/me/preferences', {
    params: { header: await sessionHeaders() },
    body: patch,
  });
  if (result.error || !result.data) throw extractApiError(result.error);
  return result.data.data;
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null);

export function usePreferences(): PreferencesContextValue {
  const value = useContext(PreferencesContext);
  if (value === null) {
    throw new Error('usePreferences must be used inside a PreferencesProvider');
  }
  return value;
}

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<PreferencesStatus>('loading');
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const mounted = useRef(false);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const data = await getPreferences();
      if (mounted.current) {
        setPrefs(data);
        setStatus('ready');
      }
    } catch {
      if (mounted.current) setStatus('error');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const setTourSeen = useCallback((seen: boolean) => {
    setPrefs((current) => {
      if (current === null) return current;
      return {
        ...current,
        tour_seen_at: seen ? (current.tour_seen_at ?? new Date().toISOString()) : null,
      };
    });
    void (async () => {
      const save = async () => {
        const data = await patchPreferences({ tour_seen: seen });
        if (mounted.current) setPrefs(data);
      };
      try {
        await save();
        return;
      } catch {
        // Keep the local choice and try once more in the background.
      }
      await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_DELAY_MS));
      try {
        await save();
      } catch {
        // Still unsaved. The tour stays closed for this page load.
      }
    })();
  }, []);

  const value = useMemo<PreferencesContextValue>(
    () => ({ status, prefs, setTourSeen, retry: load }),
    [status, prefs, setTourSeen, load],
  );

  return createElement(PreferencesContext.Provider, { value }, children);
}
