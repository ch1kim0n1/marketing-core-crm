'use client';

import { AppHeader, appHeaderLinkClass } from '@bc/brand';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { announceTitle, applyPageTitle, titleForPath } from '../lib/pageTitle.ts';
import { useAgentPendingCount } from '../lib/agent.ts';
import { AccountMenu } from './auth/AccountMenu.tsx';
import { AppearanceMenu } from './shell/AppearanceMenu.tsx';
import { CommandPalette, PALETTE_OPEN_EVENT } from './shell/CommandPalette.tsx';
import { HelpMenu } from './shell/HelpMenu.tsx';
import { NotificationBell } from './shell/NotificationBell.tsx';
import { QuickSearch } from './shell/QuickSearch.tsx';
import { SessionTimeoutWarning } from './shell/SessionTimeoutWarning.tsx';
import { ShellHotkeys } from './shell/ShellHotkeys.tsx';
import { ShortcutSheet } from './shell/ShortcutSheet.tsx';

import styles from './shell/shell.module.css';

const NAV_ITEMS = [
  { href: '/', label: 'Import' },
  { href: '/workspace', label: 'Workspace' },
  { href: '/pipeline', label: 'Pipeline' },
  { href: '/segments', label: 'Segments' },
  { href: '/campaigns', label: 'Campaigns' },
  { href: '/ask', label: 'Ask' },
  { href: '/settings', label: 'Settings' },
] as const;

// Management pages grouped under one disclosure below 1440px so the header
// still fits; at wider widths and in the phone sheet they render inline.
const MANAGE_ITEMS = [
  { href: '/approvals', label: 'Approvals' },
  { href: '/overview', label: 'Overview' },
  { href: '/readiness', label: 'Readiness' },
  { href: '/playbooks', label: 'Playbooks' },
] as const;

// The design kit page draws its own header with section links.
export function SiteHeader() {
  const pathname = usePathname();
  const [announce, setAnnounce] = useState('');
  const [manageOpen, setManageOpen] = useState(false);
  const firstNav = useRef(true);
  const pendingApprovals = useAgentPendingCount();
  const managePanelRef = useRef<HTMLDivElement>(null);

  const isActive = (href: string) =>
    href === '/' ? pathname === '/' || pathname.startsWith('/imports') : pathname.startsWith(href);

  const renderNavLink = (item: { href: string; label: string }) => (
    <Link
      key={item.href}
      className={`${appHeaderLinkClass} ${styles.navLink}`}
      href={item.href}
      aria-current={isActive(item.href) ? 'page' : undefined}
    >
      {item.label}
      {item.href === '/approvals' && pendingApprovals !== null && pendingApprovals > 0 ? (
        <span className={styles.navBadge} aria-hidden="true">
          {pendingApprovals > 9 ? '9+' : pendingApprovals}
        </span>
      ) : null}
    </Link>
  );

  // Page title fallback (#17), polite route announcement and moving focus to
  // the main landmark on navigation.
  useEffect(() => {
    applyPageTitle(titleForPath(pathname));
    if (firstNav.current) {
      firstNav.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      setAnnounce(announceTitle(document.title));
    }, 0);
    const main = document.getElementById('main');
    if (main !== null) {
      if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
      main.focus({ preventScroll: true });
    }
    return () => window.clearTimeout(timer);
  }, [pathname]);

  if (pathname.startsWith('/kit')) return null;

  // A person who is not signed in sees only the brand: the pages, search and menus need a session.
  // The invite page also renders bare: the invitee has no workspace yet.
  if (pathname === '/login' || pathname === '/invite' || pathname.startsWith('/auth/callback')) {
    return <AppHeader />;
  }

  return (
    <div className={styles.shell}>
      <AppHeader
        nav={
          <div className={styles.navScroll}>
            {NAV_ITEMS.filter((item) => item.href !== '/settings').map(renderNavLink)}
            <div className={styles.manageWrap}>
              <button
                type="button"
                className={`${appHeaderLinkClass} ${styles.navLink} ${styles.manageToggle}`}
                aria-expanded={manageOpen}
                aria-controls="site-nav-manage"
                onClick={() => setManageOpen((value) => !value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setManageOpen(false);
                    event.currentTarget.focus();
                  } else if (event.key === 'ArrowDown' && manageOpen) {
                    event.preventDefault();
                    managePanelRef.current
                      ?.querySelector<HTMLElement>('a')
                      ?.focus();
                  }
                }}
              >
                Manage
              </button>
              <div
                ref={managePanelRef}
                className={styles.managePanel}
                id="site-nav-manage"
                data-open={manageOpen || undefined}
              >
                {MANAGE_ITEMS.map(renderNavLink)}
              </div>
            </div>
            {NAV_ITEMS.filter((item) => item.href === '/settings').map(renderNavLink)}
          </div>
        }
        actions={
          <div className={styles.actionsStrip}>
            <button
              type="button"
              className={styles.iconButton}
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => window.dispatchEvent(new CustomEvent(PALETTE_OPEN_EVENT))}
            >
              Commands
            </button>
            <QuickSearch />
            <NotificationBell />
            <HelpMenu />
            <AppearanceMenu />
            <AccountMenu />
          </div>
        }
      />
      <SessionTimeoutWarning />
      <CommandPalette />
      <ShortcutSheet />
      <ShellHotkeys />
      <span className="bc-sr-only" role="status" aria-live="polite">
        {announce}
      </span>
    </div>
  );
}
