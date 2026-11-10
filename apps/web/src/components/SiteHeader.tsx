'use client';

import { AppHeader, appHeaderLinkClass } from '@bc/brand';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV_ITEMS = [
  { href: '/', label: 'Import' },
  { href: '/workspace', label: 'Workspace' },
  { href: '/pipeline', label: 'Pipeline' },
  { href: '/segments', label: 'Segments' },
  { href: '/campaigns', label: 'Campaigns' },
  { href: '/ask', label: 'Ask' },
  { href: '/settings', label: 'Settings' },
] as const;

// The design kit page draws its own header with section links.
export function SiteHeader() {
  const pathname = usePathname();
  if (pathname.startsWith('/kit')) return null;
  return (
    <AppHeader
      nav={
        <>
          {NAV_ITEMS.map((item) => {
            // Import owns the home wizard and the import detail pages.
            const active =
              item.href === '/'
                ? pathname === '/' || pathname.startsWith('/imports')
                : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                className={appHeaderLinkClass}
                href={item.href}
                aria-current={active ? 'page' : undefined}
              >
                {item.label}
              </Link>
            );
          })}
        </>
      }
    />
  );
}
