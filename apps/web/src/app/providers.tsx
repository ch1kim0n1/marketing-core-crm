'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { API_MOCK_MODE } from '../lib/api.ts';
import { mswReadyPromise } from '../lib/msw-ready.ts';

const MswLoader = dynamic(() => import('../components/MswLoader.tsx').then((mod) => mod.MswLoader), { ssr: false });

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  const [mswReady, setMswReady] = useState(!API_MOCK_MODE);

  useEffect(() => {
    if (API_MOCK_MODE) void mswReadyPromise.then(() => setMswReady(true));
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <MswLoader />
      {mswReady ? children : null}
    </QueryClientProvider>
  );
}
