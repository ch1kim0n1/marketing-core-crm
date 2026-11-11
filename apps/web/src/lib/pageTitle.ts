'use client';

import { useEffect, useRef } from 'react';

// Page titles (#17). Every page gets "<title> - Business Core". SiteHeader
// applies the route fallback below on navigation; a page can override it with
// usePageTitle, which also restores the previous title on unmount.

export const PAGE_TITLE_SUFFIX = ' - Business Core';

export const ROUTE_TITLES: Record<string, string> = {
  '/': 'Import',
  '/workspace': 'Workspace',
  '/pipeline': 'Pipeline',
  '/segments': 'Segments',
  '/campaigns': 'Campaigns',
  '/ask': 'Ask',
  '/approvals': 'Approvals',
  '/overview': 'Overview',
  '/readiness': 'Readiness',
  '/playbooks': 'Playbooks',
  '/setup': 'Set up my CRM',
  '/settings': 'Settings',
  '/kit': 'Design kit',
};

export function titleForPath(pathname: string): string {
  const exact = ROUTE_TITLES[pathname];
  if (exact) return exact;
  if (pathname === '/imports' || pathname.startsWith('/imports/')) return 'Import';
  if (pathname === '/setup' || pathname.startsWith('/setup/')) return 'Set up my CRM';
  if (pathname === '/playbooks' || pathname.startsWith('/playbooks/')) return 'Playbooks';
  return 'Business Core';
}

export function applyPageTitle(title: string): void {
  if (typeof document === 'undefined') return;
  document.title = `${title}${PAGE_TITLE_SUFFIX}`;
}

// Strip the suffixes Next metadata and applyPageTitle may leave behind so a
// live region announces the plain page name.
export function announceTitle(rawTitle: string): string {
  return rawTitle.replace(/\s*[-·]\s*Business Core$/, '').trim();
}

export function usePageTitle(title: string): void {
  const previous = useRef<string | null>(null);
  useEffect(() => {
    previous.current = document.title;
    applyPageTitle(title);
    return () => {
      if (previous.current !== null) document.title = previous.current;
    };
  }, [title]);
}
