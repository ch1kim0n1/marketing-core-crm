// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no modal dialog API; the brand Dialog needs showModal/close and
// an `open` property that reflects the attribute.
if (typeof HTMLDialogElement !== 'undefined') {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  if (typeof proto.showModal !== 'function') {
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    proto.close = function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
  }
  if (!('open' in HTMLDialogElement.prototype)) {
    Object.defineProperty(HTMLDialogElement.prototype, 'open', {
      configurable: true,
      get(this: HTMLDialogElement) {
        return this.hasAttribute('open');
      },
      set(this: HTMLDialogElement, value: boolean) {
        if (value) this.setAttribute('open', '');
        else this.removeAttribute('open');
      },
    });
  }
}

const mocks = vi.hoisted(() => ({ pathname: '/', push: vi.fn() }));

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.push }),
}));

import { PreferencesProvider, usePreferences } from '../src/lib/preferences.ts';
import { Tour } from '../src/components/tour/Tour.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { resetTourMock } from '../src/mocks/handlers-tour.ts';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  resetTourMock();
  mocks.pathname = '/';
  mocks.push.mockClear();
});
afterEach(() => server.resetHandlers());

function StatusProbe() {
  const { status } = usePreferences();
  return <span data-testid="pref-status">{status}</span>;
}

function renderTour(extra?: ReactNode) {
  return render(
    <PreferencesProvider>
      <StatusProbe />
      {extra}
      <Tour />
    </PreferencesProvider>,
  );
}

async function waitForPrefs() {
  await waitFor(() => expect(screen.getByTestId('pref-status').textContent).toBe('ready'));
}

function dialog() {
  return screen.queryByRole('dialog');
}

async function openTour() {
  renderTour();
  await waitFor(() => expect(dialog()).not.toBeNull());
}

function markSeenInStorage() {
  sessionStorage.setItem(
    'bc-mock-preferences-v1',
    JSON.stringify({ tour_seen_at: '2026-01-01T00:00:00.000Z', theme: null, text_size: null }),
  );
}

describe('Tour', () => {
  it('shows on first run when tour_seen_at is null', async () => {
    await openTour();
    expect(screen.getByRole('dialog', { name: 'Bring your file in' })).toBeTruthy();
    expect(
      screen.getByText('Drop in a spreadsheet or export from your old tool. Nothing is changed yet.'),
    ).toBeTruthy();
  });

  it('stays hidden when the tour was already seen', async () => {
    markSeenInStorage();
    renderTour();
    await waitForPrefs();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dialog()).toBeNull();
  });

  it('never shows on /kit', async () => {
    mocks.pathname = '/kit';
    renderTour();
    await waitForPrefs();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dialog()).toBeNull();
  });

  it('Skip closes the tour and patches tour_seen once', async () => {
    const patchCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const method = input instanceof Request ? input.method : (init?.method ?? 'GET');
      const url = input instanceof Request ? input.url : String(input);
      if (method === 'PATCH' && url.includes('/v1/me/preferences')) {
        patchCalls.push(url);
      }
      return originalFetch(input, init);
    });
    try {
      await openTour();
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      await waitFor(() => expect(dialog()).toBeNull());
      await waitFor(() => expect(patchCalls).toHaveLength(1));
      // Give any stray second patch a chance to land.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(patchCalls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('moves forward with Next and back with Back and arrow keys', async () => {
    await openTour();
    const dlg = () => screen.getByRole('dialog');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'We show what we found' })).toBeTruthy();

    fireEvent.keyDown(dlg(), { key: 'ArrowRight' });
    expect(screen.getByRole('heading', { name: 'You check it and approve it' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('heading', { name: 'We show what we found' })).toBeTruthy();

    fireEvent.keyDown(dlg(), { key: 'ArrowLeft' });
    expect(screen.getByRole('heading', { name: 'Bring your file in' })).toBeTruthy();
  });

  it('jumps to a scene from the progress dots', async () => {
    await openTour();
    fireEvent.click(screen.getByRole('button', { name: 'Step 4 of 5' }));
    expect(screen.getByRole('heading', { name: 'Your records appear, with their source' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Step 4 of 5' }).getAttribute('aria-current')).toBe(
      'step',
    );
  });

  it('last scene offers the three ways out', async () => {
    await openTour();
    fireEvent.click(screen.getByRole('button', { name: 'Step 5 of 5' }));
    expect(screen.getByRole('heading', { name: 'You can always undo' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import a file' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try the demo workspace' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start empty' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Start empty' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('last scene buttons navigate and close', async () => {
    const goToLastScene = async () => {
      await waitFor(() => expect(dialog()).not.toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Step 5 of 5' }));
    };

    renderTour();
    await goToLastScene();
    fireEvent.click(screen.getByRole('button', { name: 'Import a file' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(mocks.push).toHaveBeenLastCalledWith('/');

    act(() => {
      window.dispatchEvent(new Event('bc:replay-tour'));
    });
    await goToLastScene();
    fireEvent.click(screen.getByRole('button', { name: 'Try the demo workspace' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(mocks.push).toHaveBeenLastCalledWith('/workspace');
  });

  it('replay event opens the tour again after it was seen', async () => {
    renderTour();
    await waitFor(() => expect(dialog()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(dialog()).toBeNull());

    act(() => {
      window.dispatchEvent(new Event('bc:replay-tour'));
    });
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.getByRole('heading', { name: 'Bring your file in' })).toBeTruthy();
  });

  it('returns focus to the page when it closes', async () => {
    const outside = document.createElement('button');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    try {
      renderTour();
      outside.focus();
      await waitFor(() => expect(dialog()).not.toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      await waitFor(() => expect(dialog()).toBeNull());
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('renders still frames under reduced motion', async () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      await openTour();
      const scene = document.querySelector('[data-motion="still"]');
      expect(scene).not.toBeNull();
      const art = document.querySelector('svg[data-motion="still"]');
      expect(art).not.toBeNull();
      expect(document.querySelector('[data-motion="animate"]')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});
