// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ImportWizard } from '../src/components/ImportWizard.tsx';
import { ValidateStep } from '../src/components/ReviewSteps.tsx';
import { WorkspaceBrowser } from '../src/components/WorkspaceBrowser.tsx';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { fixtureByFilename } from '../src/mocks/fixtures.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };

function idem() {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

function headers(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', ...WORKSPACE, ...extra };
}

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

async function apiGet(path: string) {
  const response = await fetch(`${BASE}${path}`, { headers: WORKSPACE });
  return response.json() as Promise<{ data: Record<string, unknown> }>;
}

async function apiPost(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

async function createImport(filename: string): Promise<string> {
  const fixture = fixtureByFilename(filename);
  const response = await fetch(`${BASE}/v1/imports`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify({
      filename,
      size_bytes: fixture?.sizeBytes ?? 100,
      sha256: 'a'.repeat(64),
    }),
  });
  const body = (await response.json()) as { data: { import_id: string } };
  return body.data.import_id;
}

async function statusOf(id: string) {
  return (await apiGet(`/v1/imports/${id}`)).data;
}

async function completeAndProfile(id: string) {
  await apiPost(`/v1/imports/${id}/complete-upload`, { sha256: 'a'.repeat(64) });
  await statusOf(id); // advance worker: UPLOADED -> MAPPING_PROPOSED
}

async function saveMapping(id: string) {
  const status = await statusOf(id);
  const revision = status.job_revision as number;
  const ir = {
    version: '1',
    source: { artifact_id: status.artifact_id as string, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [{ source: 'Email', target: 'email', transform: 'trim_lower' }],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
  const response = await apiPost(`/v1/imports/${id}/mapping`, {
    mapping_ir: ir,
    expected_revision: revision,
  });
  expect(response.status).toBe(200);
  return ir;
}

async function validate(id: string, acknowledge: string[] = []) {
  const revision = (await statusOf(id)).job_revision as number;
  const response = await apiPost(`/v1/imports/${id}/validate`, {
    expected_revision: revision,
    ...(acknowledge.length ? { acknowledge_warnings: acknowledge } : {}),
  });
  expect(response.status).toBe(200);
}

async function driveToState(id: string, target: 'REVIEW_REQUIRED' | 'VALIDATED' | 'AWAITING_APPROVAL' | 'COMPLETE') {
  await completeAndProfile(id);
  if (target === 'REVIEW_REQUIRED') {
    await saveMapping(id);
    return;
  }
  await saveMapping(id);
  await validate(id);
  await statusOf(id); // VALIDATING -> VALIDATED
  if (target === 'VALIDATED') return;
  await statusOf(id); // VALIDATED -> AWAITING_APPROVAL
  if (target === 'AWAITING_APPROVAL') return;
  // approve + execute + poll to COMPLETE
  const validation = (await apiGet(`/v1/imports/${id}/validation`)).data as { validation_hash: string };
  const status = await statusOf(id);
  const mappingHash = (status.current_mapping as { mapping_hash: string } | undefined)?.mapping_hash;
  expect(mappingHash).toBeTruthy();
  const approved = await apiPost(`/v1/imports/${id}/approve`, {
    mapping_hash: mappingHash,
    validation_hash: validation.validation_hash,
  });
  const approval = (await approved.json()) as { data: { approval_token: string } };
  await apiPost(`/v1/imports/${id}/execute`, { approval_token: approval.data.approval_token });
  for (let i = 0; i < 15; i += 1) {
    const current = await statusOf(id);
    if (current.state === 'COMPLETE') return;
  }
  throw new Error('import did not reach COMPLETE');
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => resetMockState());
afterEach(() => server.resetHandlers());

describe('ImportWizard server-state restoration', () => {
  it('restores the upload step for a fresh import', async () => {
    const id = await createImport('f01_contacts.csv');
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Finish your upload')).toBeInTheDocument();
  });

  it('restores the inspect step at MAPPING_PROPOSED', async () => {
    const id = await createImport('f01_contacts.csv');
    await completeAndProfile(id);
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Review what we found')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /continue/i })).toBeInTheDocument();
  });

  it('restores the map step at REVIEW_REQUIRED', async () => {
    const id = await createImport('f01_contacts.csv');
    await driveToState(id, 'REVIEW_REQUIRED');
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Map your columns')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Save mapping' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check my data' })).toBeInTheDocument();
  });

  it('shows check results with counts, warnings and unmapped columns', async () => {
    const id = await createImport('f11_contacts.json');
    await driveToState(id, 'VALIDATED');
    renderWithClient(<ValidateStep importId={id} jobRevision={1} profile={null} />);
    expect(await screen.findByText('A few things to review')).toBeInTheDocument();
    expect(await screen.findByText(/3 rows read, 3 ready/)).toBeInTheDocument();
    expect(screen.getByText(/List values kept as text/)).toBeInTheDocument();
    expect(screen.getByText(/company.name, address.city, tags/)).toBeInTheDocument();
  });

  it('restores the approve step at AWAITING_APPROVAL with hashes', async () => {
    const id = await createImport('f01_contacts.csv');
    await driveToState(id, 'AWAITING_APPROVAL');
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Approve the import')).toBeInTheDocument();
    const approve = await screen.findByRole('button', { name: 'Approve and import' });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(screen.getByText(/Mapping [0-9a-f]/)).toBeInTheDocument();
  });

  it('disables approval while validation FAILED', async () => {
    const id = await createImport('f05_latin1_contacts.csv');
    await completeAndProfile(id);
    await saveMapping(id);
    await validate(id); // no acknowledgement, so the run fails on encoding
    await statusOf(id); // VALIDATED with FAILED run
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('This file is not UTF-8 encoded')).toBeInTheDocument();
    const checkbox = screen.getByRole('checkbox');
    const recheck = screen.getByRole('button', { name: 'Check again' });
    expect(recheck).toBeDisabled();
    fireEvent.click(checkbox);
    expect(recheck).toBeEnabled();
  });

  it('restores the progress step while importing', async () => {
    const id = await createImport('f01_contacts.csv');
    await driveToState(id, 'AWAITING_APPROVAL');
    const validation = (await apiGet(`/v1/imports/${id}/validation`)).data as { validation_hash: string };
    const status = await statusOf(id);
    const mappingHash = (status.current_mapping as { mapping_hash: string }).mapping_hash;
    const approved = await apiPost(`/v1/imports/${id}/approve`, {
      mapping_hash: mappingHash,
      validation_hash: validation.validation_hash,
    });
    const approval = (await approved.json()) as { data: { approval_token: string } };
    await apiPost(`/v1/imports/${id}/execute`, { approval_token: approval.data.approval_token });
    await statusOf(id); // IMPORTING step 1
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Import in progress')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
  });

  it('restores the finish step at COMPLETE with reconciliation counts', async () => {
    const id = await createImport('f01_contacts.csv');
    await driveToState(id, 'COMPLETE');
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Import finished')).toBeInTheDocument();
    expect(await screen.findByText(/2 imported/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open your workspace' })).toBeInTheDocument();
  });

  it('restores the failed step for a broken file', async () => {
    const id = await createImport('f11_malformed.json');
    await completeAndProfile(id); // advances to FAILED inside statusOf? complete then status
    // completeAndProfile calls statusOf once which advances profile -> FAILED
    renderWithClient(<ImportWizard importId={id} />);
    expect(await screen.findByText('Import failed')).toBeInTheDocument();
    expect(screen.getByText(/INVALID_JSON/)).toBeInTheDocument();
  });

  it('shows an error state when the status request fails', async () => {
    server.use(
      http.get(/\/v1\/imports\/[^/]+$/, () =>
        HttpResponse.json({ error: { code: 'FORBIDDEN', message: 'No access.', request_id: 'r1' } }, { status: 403 }),
      ),
    );
    renderWithClient(<ImportWizard importId="00000000-0000-4000-8000-0000000000ff" />);
    expect(await screen.findByText('Import not found')).toBeInTheDocument();
    expect(screen.getByText(/No access/)).toBeInTheDocument();
  });
});

describe('WorkspaceBrowser', () => {
  it('shows the empty state before any import', async () => {
    renderWithClient(<WorkspaceBrowser />);
    expect(await screen.findByText(/No contacts yet/)).toBeInTheDocument();
  });

  it('lists imported contacts and opens detail with the keyboard', async () => {
    const id = await createImport('f01_contacts.csv');
    await driveToState(id, 'COMPLETE');
    renderWithClient(<WorkspaceBrowser />);
    const table = await screen.findByRole('table', { name: /contact records table/i });
    expect(await screen.findByText('Alice Chen')).toBeInTheDocument();
    expect(screen.getByText('Bob Jones')).toBeInTheDocument();
    const tbody = table.querySelector('tbody') as HTMLElement;
    fireEvent.keyDown(tbody, { key: 'ArrowDown' });
    fireEvent.keyDown(tbody, { key: 'Enter' });
    expect(await screen.findByLabelText('Record details')).toBeInTheDocument();
    expect(screen.getByText('alice@acme.example')).toBeInTheDocument();
    expect(screen.getByText('Source')).toBeInTheDocument();
    fireEvent.keyDown(tbody, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByLabelText('Record details')).not.toBeInTheDocument());
  });

  it('pages with the cursor when more than one page exists', async () => {
    const id = await createImport('bulk_contacts.csv');
    await driveToState(id, 'COMPLETE');
    renderWithClient(<WorkspaceBrowser />);
    expect(await screen.findByText('Bulk Contact 001')).toBeInTheDocument();
    const next = await screen.findByRole('button', { name: 'Next' });
    fireEvent.click(next);
    expect(await screen.findByText('Bulk Contact 021')).toBeInTheDocument();
    expect(screen.queryByText('Bulk Contact 001')).not.toBeInTheDocument();
  });

  it('shows a permission error for a forbidden workspace', async () => {
    server.use(
      http.get(/\/v1\/object-types$/, () =>
        HttpResponse.json({ error: { code: 'FORBIDDEN', message: 'Denied.', request_id: 'r2' } }, { status: 403 }),
      ),
    );
    renderWithClient(<WorkspaceBrowser />);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
  });
});
