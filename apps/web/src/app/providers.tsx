'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import type { ReactNode } from 'react';

const MswLoader = dynamic(() => import('../components/MswLoader.tsx').then((mod) => mod.MswLoader), { ssr: false });

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <MswLoader />
      {children}
    </QueryClientProvider>
  );
}
