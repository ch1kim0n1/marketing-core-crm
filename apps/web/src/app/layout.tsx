import type { Metadata, Viewport } from 'next';
import { Figtree, JetBrains_Mono } from 'next/font/google';
import type { ReactNode } from 'react';

import 'twenty-ui/src/theme/theme-light.css';
import '@bc/brand/theme.css';
import '@bc/brand/motion.css';
import './globals.css';

import { SiteHeader } from '../components/SiteHeader.tsx';
import { Providers } from './providers.tsx';

const sans = Figtree({ subsets: ['latin'], variable: '--bc-font-sans', display: 'swap' });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--bc-font-mono', display: 'swap' });

export const metadata: Metadata = {
  title: 'Business Core',
  description: 'Import your data into a usable CRM workspace.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`light bc-brand ${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body>
        <Providers>
          <SiteHeader />
          {children}
        </Providers>
      </body>
    </html>
  );
}
