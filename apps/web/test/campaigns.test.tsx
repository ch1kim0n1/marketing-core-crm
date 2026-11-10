// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CampaignsScreen } from '../src/components/CampaignsScreen.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function detailPanel() {
  return screen.getByRole('complementary', { name: 'Campaign details' });
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('CampaignsScreen states', () => {
  it('shows a loading state while data is on its way', () => {
    renderWithClient(<CampaignsScreen />);
    expect(screen.getByText('Loading your campaigns…')).toBeInTheDocument();
  });

  it('shows an error state with retry when loading fails', async () => {
    server.use(
      http.get(/\/v1\/object-types$/, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'Server is down.', request_id: 'r1' } },
          { status: 500 },
        ),
      ),
    );
    renderWithClient(<CampaignsScreen />);
    expect(await screen.findByText('We could not load your campaigns.')).toBeInTheDocument();
    expect(screen.getByText('Server is down.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows the empty state and keeps the create form available', async () => {
    server.use(
      http.get(/\/v1\/objects$/, () =>
        HttpResponse.json({ data: [], meta: { request_id: 't', next_cursor: null } }),
      ),
    );
    renderWithClient(<CampaignsScreen />);
    expect(await screen.findByText('No campaigns yet')).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'New campaign' })).toBeInTheDocument();
  });
});

describe('CampaignsScreen list and detail', () => {
  it('lists seeded campaigns and shows the detail card', async () => {
    renderWithClient(<CampaignsScreen />);
    const list = await screen.findByRole('region', { name: 'Campaigns' });
    expect(within(list).getByText('Spring email series')).toBeInTheDocument();
    expect(within(list).getByText('Winter webinar')).toBeInTheDocument();

    fireEvent.click(within(list).getByRole('row', { name: /Spring email series/ }));
    const detail = detailPanel();
    await waitFor(() => expect(within(detail).getByText(/Qualified contacts/)).toBeInTheDocument());
    expect(within(detail).getByText(/0 members/)).toBeInTheDocument();
    expect(within(detail).getByText('Contacts where Stage equals qualified')).toBeInTheDocument();
    expect(within(detail).getByText('$5,000.00')).toBeInTheDocument();
    expect(within(detail).getByText('Mar 1, 2026')).toBeInTheDocument();
    expect(within(detail).getByText('May 31, 2026')).toBeInTheDocument();
    expect(within(detail).getAllByText('Not tracked yet')).toHaveLength(2);
    expect(within(detail).getByText('No spend data is connected to this campaign yet.')).toBeInTheDocument();
    expect(within(detail).getByText('Campaign results are not measured yet.')).toBeInTheDocument();
  });

  it('shows no audience for a campaign without a segment link', async () => {
    renderWithClient(<CampaignsScreen />);
    const list = await screen.findByRole('region', { name: 'Campaigns' });
    fireEvent.click(within(list).getByRole('row', { name: /Winter webinar/ }));
    const detail = detailPanel();
    expect(await within(detail).findByText('No audience segment yet.')).toBeInTheDocument();
    expect(within(detail).getByText('No budget')).toBeInTheDocument();
  });
});

describe('CampaignsScreen create form', () => {
  it('creates a campaign linked to a segment', async () => {
    renderWithClient(<CampaignsScreen />);
    await screen.findByRole('region', { name: 'Campaigns' });

    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Webinar push' } });
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'events' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    fireEvent.change(screen.getByLabelText('Budget'), { target: { value: '250' } });
    fireEvent.change(screen.getByLabelText('Currency'), { target: { value: 'EUR' } });
    // Wait for the segments query so the option exists before selecting it.
    await screen.findByRole('option', { name: 'Qualified contacts' });
    fireEvent.change(screen.getByLabelText('Audience segment'), { target: { value: 'seed-segment-qualified' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));

    const detail = await screen.findByRole('complementary', { name: 'Campaign details' });
    // The breadcrumb and the panel title both show the campaign name.
    await waitFor(() => expect(within(detail).getAllByText('Webinar push').length).toBeGreaterThan(0));
    expect(within(detail).getByText('Events')).toBeInTheDocument();
    expect(within(detail).getByText('Active')).toBeInTheDocument();
    expect(within(detail).getByText('€250.00')).toBeInTheDocument();
    await waitFor(() => expect(within(detail).getByText(/Qualified contacts/)).toBeInTheDocument());

    const list = screen.getByRole('region', { name: 'Campaigns' });
    await waitFor(() => expect(within(list).getByText('Webinar push')).toBeInTheDocument());
  });

  it('rejects a budget that is not a number', async () => {
    renderWithClient(<CampaignsScreen />);
    await screen.findByRole('region', { name: 'Campaigns' });

    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Bad budget' } });
    fireEvent.change(screen.getByLabelText('Budget'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create campaign' }));

    const form = screen.getByRole('form', { name: 'New campaign' });
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'Enter a budget of 0 or more, like 500 or 1250.50.',
    );
    expect(screen.queryByText('Bad budget')).not.toBeInTheDocument();
  });
});
