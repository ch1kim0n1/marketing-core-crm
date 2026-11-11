import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AppHeader, appHeaderLinkClass, BrandMark, EmptyState, Wordmark } from '../src/index.ts';

describe('BrandMark', () => {
  it('is aria-hidden without a title', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).not.toHaveAttribute('role');
  });

  it('has role img and an accessible name with a title', () => {
    render(<BrandMark title="Business Core logo" />);
    expect(screen.getByRole('img', { name: 'Business Core logo' })).toBeInTheDocument();
  });
});

describe('Wordmark', () => {
  it('renders the Business Core text', () => {
    render(<Wordmark />);
    expect(screen.getByText('Business Core')).toBeInTheDocument();
  });

  it('renders no svg when withMark is false', () => {
    const { container } = render(<Wordmark withMark={false} />);
    expect(container.querySelector('svg')).toBeNull();
    expect(screen.getByText('Business Core')).toBeInTheDocument();
  });
});

describe('AppHeader', () => {
  it('renders the main nav, home link, skip link and actions', () => {
    render(
      <AppHeader
        nav={<a className={appHeaderLinkClass} href="/contacts">Contacts</a>}
        actions={<button type="button">New contact</button>}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveAttribute('href', '#main');
    expect(screen.getByRole('link', { name: 'Business Core home' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: 'New contact' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Contacts' })).toBeInTheDocument();
  });

  it('uses a custom homeHref', () => {
    render(<AppHeader homeHref="/dashboard" />);
    expect(screen.getByRole('link', { name: 'Business Core home' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
  });

  it('opens the menu sheet and returns focus on Escape', () => {
    render(
      <AppHeader
        nav={<a className={appHeaderLinkClass} href="/contacts">Contacts</a>}
        actions={<button type="button">New contact</button>}
      />,
    );
    const menu = screen.getByRole('button', { name: 'Menu' });
    expect(menu).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(menu);
    expect(menu).toHaveAttribute('aria-expanded', 'true');
    const contacts = screen.getByRole('link', { name: 'Contacts' });
    contacts.focus();
    fireEvent.keyDown(contacts, { key: 'Escape' });
    expect(menu).toHaveAttribute('aria-expanded', 'false');
    expect(menu).toHaveFocus();
  });
});

describe('EmptyState', () => {
  it('renders title, description and action', () => {
    render(
      <EmptyState
        title="No contacts yet"
        description="Import a file to bring your contacts into Business Core."
        action={<button type="button">Import file</button>}
      />,
    );
    expect(screen.getByText('No contacts yet')).toBeInTheDocument();
    expect(
      screen.getByText('Import a file to bring your contacts into Business Core.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import file' })).toBeInTheDocument();
  });

  it('has no status role by default', () => {
    const { container } = render(<EmptyState title="Empty" description="Nothing here." />);
    expect(container.firstChild).not.toHaveAttribute('role');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('has role status when live is true', () => {
    render(<EmptyState live title="Syncing" description="Waiting for the import to finish." />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});
