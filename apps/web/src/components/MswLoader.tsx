'use client';

import { useEffect } from 'react';

import { API_MOCK_MODE } from '../lib/api.ts';
import { markMswReady } from '../lib/msw-ready.ts';

export function MswLoader() {
  useEffect(() => {
    if (!API_MOCK_MODE) {
      document.documentElement.setAttribute('data-msw-ready', 'true');
      markMswReady();
      return;
    }
    let cancelled = false;
    void import('../mocks/browser.ts').then(({ worker }) => {
      if (cancelled) return;
      void worker.start({ onUnhandledFrame: 'bypass' }).then(() => {
        document.documentElement.setAttribute('data-msw-ready', 'true');
        markMswReady();
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
