// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pathname: '/' }));

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { SiteHeader } from '../src/components/SiteHeader.tsx';

function link(name: string) {
  return screen.getByRole('link', { name });
}

describe('SiteHeader', () => {
  it('marks the active page with aria-current', () => {
    mocks.pathname = '/workspace';
    render(<SiteHeader />);
    for (const name of ['Import', 'Workspace', 'Pipeline', 'Segments', 'Campaigns']) {
      expect(link(name)).toBeInTheDocument();
    }
    expect(link('Workspace')).toHaveAttribute('aria-current', 'page');
    for (const name of ['Import', 'Pipeline', 'Segments', 'Campaigns']) {
      expect(link(name)).not.toHaveAttribute('aria-current');
    }
  });

  it('marks Import active on the home wizard and import detail pages', () => {
    mocks.pathname = '/';
    const { unmount } = render(<SiteHeader />);
    expect(link('Import')).toHaveAttribute('aria-current', 'page');
    unmount();

    mocks.pathname = '/imports/some-id';
    render(<SiteHeader />);
    expect(link('Import')).toHaveAttribute('aria-current', 'page');
    expect(link('Workspace')).not.toHaveAttribute('aria-current');
  });
});

describe('Manage grouping', () => {
  it('groups Approvals, Overview, Readiness and Playbooks behind a Manage disclosure', () => {
    mocks.pathname = '/';
    render(<SiteHeader />);
    const toggle = screen.getByRole('button', { name: 'Manage' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const panel = document.getElementById('site-nav-manage');
    expect(panel).not.toBeNull();
    for (const name of ['Approvals', 'Overview', 'Readiness', 'Playbooks']) {
      expect(within(panel as HTMLElement).getByRole('link', { name: new RegExp(name) })).toBeInTheDocument();
    }
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(link('Playbooks')).toHaveAttribute('href', '/playbooks');
  });
});
