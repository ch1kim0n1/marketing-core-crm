// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApi, sessionHeaders } from '../src/lib/api.ts';
import {
  getPreferences,
  patchPreferences,
  PreferencesProvider,
  usePreferences,
} from '../src/lib/preferences.ts';
import type { PreferencesContextValue } from '../src/lib/preferences.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { resetTourMock } from '../src/mocks/handlers-tour.ts';

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  resetTourMock();
});
afterEach(() => server.resetHandlers());

let latest: PreferencesContextValue | null = null;

function Probe() {
  const value = usePreferences();
  latest = value;
  return (
    <div>
      <span data-testid="status">{value.status}</span>
      <span data-testid="seen">{value.prefs?.tour_seen_at ?? 'null'}</span>
      <button type="button" onClick={() => value.setTourSeen(true)}>
        mark seen
      </button>
      <button type="button" onClick={() => value.retry()}>
        retry
      </button>
    </div>
  );
}

function renderProvider() {
  return render(
    <PreferencesProvider>
      <Probe />
    </PreferencesProvider>,
  );
}

describe('PreferencesProvider', () => {
  it('starts loading, then becomes ready with server preferences', async () => {
    renderProvider();
    expect(screen.getByTestId('status').textContent).toBe('loading');
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('ready'));
    expect(screen.getByTestId('seen').textContent).toBe('null');
    expect(latest?.prefs).toEqual({ tour_seen_at: null, theme: null, text_size: null });
  });

  it('reports error when the request fails and recovers on retry', async () => {
    server.use(
      http.get(/\/v1\/me\/preferences$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'boom', request_id: 'r1' } },
          { status: 500 },
        ),
      ),
    );
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('error'));

    server.resetHandlers();
    await act(async () => {
      screen.getByRole('button', { name: 'retry' }).click();
    });
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('ready'));
  });

  it('setTourSeen patches the server and updates prefs', async () => {
    renderProvider();
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('ready'));

    await act(async () => {
      screen.getByRole('button', { name: 'mark seen' }).click();
    });
    await waitFor(() => expect(screen.getByTestId('seen').textContent).not.toBe('null'));

    const stored = await getPreferences();
    expect(stored.tour_seen_at).not.toBeNull();
  });
});

describe('preferences mock endpoints', () => {
  it('stamps tour_seen_at once and clears it on false', async () => {
    const first = await patchPreferences({ tour_seen: true });
    expect(first.tour_seen_at).not.toBeNull();
    const stamp = first.tour_seen_at;

    const again = await patchPreferences({ tour_seen: true });
    expect(again.tour_seen_at).toBe(stamp);

    const cleared = await patchPreferences({ tour_seen: false });
    expect(cleared.tour_seen_at).toBeNull();
  });

  it('stores nullable theme and text_size', async () => {
    const patched = await patchPreferences({ theme: 'dark', text_size: 'large' });
    expect(patched.theme).toBe('dark');
    expect(patched.text_size).toBe('large');

    const cleared = await patchPreferences({ theme: null, text_size: null });
    expect(cleared.theme).toBeNull();
    expect(cleared.text_size).toBeNull();
  });

  it('rejects unknown fields with the error envelope', async () => {
    const api = createApi();
    const result = await api.PATCH('/v1/me/preferences', {
      params: { header: await sessionHeaders() },
      body: { bogus: true } as never,
    });
    expect(result.response.status).toBe(400);
    expect(result.error).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });
});
