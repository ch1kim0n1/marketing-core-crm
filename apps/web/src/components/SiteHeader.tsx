'use client';

import { AppHeader, appHeaderLinkClass } from '@bc/brand';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

// The design kit page draws its own header with section links.
export function SiteHeader() {
  const pathname = usePathname();
  if (pathname.startsWith('/kit')) return null;
  return (
    <AppHeader
      nav={
        <>
          <Link className={appHeaderLinkClass} href="/">
            Import
          </Link>
          <Link className={appHeaderLinkClass} href="/workspace">
            Workspace
          </Link>
          <Link className={appHeaderLinkClass} href="/pipeline">
            Pipeline
          </Link>
          <Link className={appHeaderLinkClass} href="/segments">
            Segments
          </Link>
          <Link className={appHeaderLinkClass} href="/campaigns">
            Campaigns
          </Link>
        </>
      }
    />
  );
}
