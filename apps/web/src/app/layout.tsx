import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import 'twenty-ui/src/theme/theme-light.css';
import './globals.css';

import { Providers } from './providers.tsx';

export const metadata: Metadata = {
  title: 'Business Core',
  description: 'Import your data into a usable CRM workspace.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="light">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
