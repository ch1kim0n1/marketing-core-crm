import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
export type TextSize = 'normal' | 'large' | 'xlarge';
export type AppearanceState = { theme: Theme; textSize: TextSize };

const STORAGE_KEY = 'bc.appearance';
const EVENT = 'bc:appearance';
const DEFAULT: AppearanceState = { theme: 'light', textSize: 'normal' };

function valid(value: unknown): AppearanceState | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const theme = v.theme === 'dark' ? 'dark' : 'light';
  const textSize = v.textSize === 'large' || v.textSize === 'xlarge' ? v.textSize : 'normal';
  return { theme, textSize };
}

function readStored(): AppearanceState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw !== null) return valid(JSON.parse(raw)) ?? DEFAULT;
  } catch {
    // storage blocked or corrupt: use the defaults
  }
  return DEFAULT;
}

function apply(state: AppearanceState): void {
  const root = document.documentElement;
  root.dataset.theme = state.theme;
  root.dataset.textSize = state.textSize;
}

function currentFromDom(): AppearanceState {
  const root = document.documentElement;
  return (
    valid({ theme: root.dataset.theme, textSize: root.dataset.textSize }) ?? readStored()
  );
}

/** Applies and saves a change, then tells every hook instance and subscriber. */
export function setAppearance(patch: Partial<AppearanceState>): AppearanceState {
  const next: AppearanceState = { ...currentFromDom(), ...patch };
  apply(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // not saved, still applied for this page
  }
  window.dispatchEvent(new CustomEvent<AppearanceState>(EVENT, { detail: next }));
  return next;
}

/** Calls cb on every appearance change. Returns the unsubscribe function. */
export function subscribeAppearance(cb: (state: AppearanceState) => void): () => void {
  const handler = (event: Event) => cb((event as CustomEvent<AppearanceState>).detail);
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}

export function useAppearance(onChange?: (state: AppearanceState) => void) {
  const [state, setState] = useState<AppearanceState>(DEFAULT);

  useEffect(() => {
    const initial = readStored();
    apply(initial);
    setState(initial);
    return subscribeAppearance((next) => setState(next));
  }, []);

  useEffect(() => {
    if (onChange === undefined) return;
    return subscribeAppearance(onChange);
  }, [onChange]);

  const setTheme = useCallback((theme: Theme) => void setAppearance({ theme }), []);
  const setTextSize = useCallback((textSize: TextSize) => void setAppearance({ textSize }), []);
  return { ...state, setTheme, setTextSize };
}

// Inline this in <head> so the saved choice applies before the first paint.
export const appearanceInitScript = `(function(){try{var s=JSON.parse(localStorage.getItem('${STORAGE_KEY}')||'null');if(s){var r=document.documentElement;if(s.theme==='dark')r.dataset.theme='dark';if(s.textSize==='large'||s.textSize==='xlarge')r.dataset.textSize=s.textSize;}}catch(e){}})();`;
