'use client';

import { useEffect } from 'react';

export function MswLoader() {
  useEffect(() => {
    let cancelled = false;
    void import('../mocks/browser.ts').then(({ worker }) => {
      if (cancelled) return;
      void worker.start().then(() => {
        document.documentElement.setAttribute('data-msw-ready', 'true');
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
