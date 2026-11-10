import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApproveStep } from '../src/components/ReviewSteps.tsx';
import type { ImportStatusWithMapping, ValidationView } from '../src/lib/wizard.ts';

const getMock = vi.fn();
const postMock = vi.fn();

vi.mock('../src/lib/api.ts', () => ({
  createApi: () => ({ GET: getMock, POST: postMock }),
  mutationHeaders: async () => ({}),
  newIdempotencyKey: () => 'test-idem-key',
  sessionHeaders: async () => ({}),
  sha256Hex: async () => 'hash',
}));

function statusWith(mappingHash: string | null): ImportStatusWithMapping {
  return {
    state: 'AWAITING_APPROVAL',
    job_revision: 3,
    filename: 'f01_contacts.csv',
    warnings: [],
    counts: { parsed: 2, imported: 0, quarantined: 0, explicitly_skipped: 0, relations_created: 0, unresolved_relations: 0 },
    current_mapping: mappingHash
      ? { revision: 1, mapping_ir: {} as never, mapping_hash: mappingHash }
      : null,
  } as unknown as ImportStatusWithMapping;
}

function validation(errors: unknown[]): ValidationView {
  return {
    id: 'val-1',
    validation_hash: 'vh-1',
    status: 'WARNINGS',
    parsed: 2,
    valid: 1,
    quarantined: 1,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    errors,
  } as unknown as ValidationView;
}

function renderApprove(status: ImportStatusWithMapping) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ApproveStep importId="imp-1" status={status} onChangeMatchKey={() => {}} />
    </QueryClientProvider>,
  );
}

describe('ApproveStep duplicate gating', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    window.sessionStorage.clear();
  });

  it('keeps Approve disabled until "I have read this" is ticked when duplicates exist', async () => {
    getMock.mockResolvedValue({
      data: {
        data: validation([
          {
            table_key: 'contacts',
            row_number: 2,
            error_code: 'DUPLICATE_KEY',
            field: 'email',
            remediation: 'Two rows share the same email.',
          },
        ]),
      },
    });
    renderApprove(statusWith('mh-1'));

    const approve = await screen.findByRole('button', { name: 'Approve and import' });
    await waitFor(() => expect(approve).toBeDisabled());
    expect(screen.getByText('1 row look like records you already have.')).toBeInTheDocument();
    expect(screen.getByText(/default is to continue and skip/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go back and change the match key' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel this import' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'I have read this' }));
    await waitFor(() => expect(approve).toBeEnabled());
  });

  it('does not gate approval when no duplicates exist', async () => {
    getMock.mockResolvedValue({ data: { data: validation([]) } });
    renderApprove(statusWith('mh-1'));

    const approve = await screen.findByRole('button', { name: 'Approve and import' });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(screen.queryByRole('checkbox', { name: 'I have read this' })).not.toBeInTheDocument();
  });
});
