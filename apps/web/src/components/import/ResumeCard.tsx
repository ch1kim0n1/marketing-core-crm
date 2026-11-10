'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { ConfirmDialog, ErrorPanel, SkeletonCard, SkeletonRegion } from '@bc/brand';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from '../../lib/api.ts';
import {
  firstUnfinished,
  isUnfinishedImportState,
  readLastImport,
  timeAgo,
  type ImportSummaryLike,
} from '../../lib/import/resume.ts';
import { extractApiError, stateLabel, type ApiErrorInfo, type ImportStatusWithMapping } from '../../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

type ImportSummary = ImportSummaryLike & {
  size_bytes?: number;
  rolled_back_at?: string | null;
};

async function fetchSummaries(): Promise<ImportSummary[]> {
  const api = createApi();
  const result = await api.GET('/v1/imports', {
    params: { query: { limit: 10 }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) {
    throw extractApiError(result.error);
  }
  return result.data.data as ImportSummary[];
}

async function fetchStatus(importId: string): Promise<ImportStatusWithMapping | null> {
  const api = createApi();
  const result = await api.GET('/v1/imports/{id}', {
    params: { path: { id: importId }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) return null;
  return result.data.data as ImportStatusWithMapping;
}

type Candidate = { id: string; filename: string; state: string; at?: string };

// Picks the import to resume: the newest unfinished row from GET /v1/imports,
// verified through GET /v1/imports/{id}; falls back to the id remembered in
// localStorage when the list does not cover it (for example right after the
// import was created or when another handler answers the list route).
async function resolveCandidate(summaries: ImportSummary[]): Promise<Candidate | null> {
  const fromList = firstUnfinished(summaries);
  const remembered = readLastImport();
  const ids = [fromList?.id, remembered?.id].filter((id): id is string => Boolean(id));
  for (const id of [...new Set(ids)]) {
    const status = await fetchStatus(id);
    if (status && isUnfinishedImportState(status.state)) {
      return {
        id,
        filename: status.filename ?? fromList?.filename ?? remembered?.filename ?? 'your file',
        state: status.state,
        at: status.updated_at ?? status.created_at,
      };
    }
  }
  return null;
}

function Page({ children }: { children: ReactNode }) {
  return (
    <div className="bc-page" style={{ paddingBlockEnd: 0 }}>
      {children}
    </div>
  );
}

export function ResumeImportCard() {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<ApiErrorInfo | null>(null);
  const [cancelled, setCancelled] = useState(false);

  const query = useQuery({
    queryKey: ['import-summaries'],
    queryFn: async () => resolveCandidate(await fetchSummaries()),
    retry: false,
    staleTime: 10_000,
  });

  const startOver = async () => {
    const candidate = query.data;
    if (!candidate || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    const status = await fetchStatus(candidate.id);
    if (!status) {
      setCancelError({ code: 'UNKNOWN', message: 'We could not reach this import. Try again.' });
      setCancelling(false);
      return;
    }
    const api = createApi();
    const result = await api.POST('/v1/imports/{id}/cancel', {
      params: {
        path: { id: candidate.id },
        header: await mutationHeaders(newIdempotencyKey()),
      },
      body: { expected_revision: status.job_revision },
    });
    setCancelling(false);
    if (result.error || !result.data) {
      setCancelError(extractApiError(result.error));
      return;
    }
    setCancelled(true);
    setConfirming(false);
    await queryClient.invalidateQueries({ queryKey: ['import-summaries'] });
    await queryClient.invalidateQueries({ queryKey: ['import-status', candidate.id] });
  };

  if (query.isPending) {
    return (
      <Page>
        <section aria-label="Pick up where you left off">
          <SkeletonRegion label="Checking for an unfinished import">
            <SkeletonCard />
          </SkeletonRegion>
        </section>
      </Page>
    );
  }
  if (query.isError) {
    return (
      <Page>
        <section className="bc-card bc-stack" aria-label="Pick up where you left off">
          <Text size="md" weight="semibold">
            Pick up where you left off
          </Text>
          <ErrorPanel
            title="We could not check your imports"
            message={extractApiError(query.error).message}
            onRetry={() => void query.refetch()}
          />
        </section>
      </Page>
    );
  }
  const candidate = query.data;
  if (!candidate || cancelled) return null;

  return (
    <Page>
      <section className="bc-card bc-stack" aria-label="Pick up where you left off">
        <Text size="md" weight="semibold">
          Pick up where you left off
        </Text>
        <div className="bc-stack" style={{ gap: '0.25rem' }}>
          <Text size="sm" weight="medium">
            {candidate.filename}
          </Text>
          <Text size="sm" color="secondary">
            {stateLabel(candidate.state)}
            {candidate.at ? ` · ${timeAgo(candidate.at)}` : ''}
          </Text>
        </div>
        {cancelError ? (
          <ErrorPanel
            title="Could not cancel the import"
            message={cancelError.message}
            details={['Code: ' + cancelError.code, 'Request ID: ' + (cancelError.requestId ?? 'not provided')].join('\n')}
            onRetry={() => void startOver()}
          />
        ) : null}
        <div className="bc-row">
          <Link className="bc-button" href={`/imports/${candidate.id}`}>
            Continue
          </Link>
          <button type="button" className="bc-button bc-button-secondary" onClick={() => setConfirming(true)}>
            Start over
          </button>
        </div>
      </section>
      <ConfirmDialog
        open={confirming}
        onConfirm={() => void startOver()}
        onCancel={() => setConfirming(false)}
        title="Start this import over?"
        consequence={`This cancels the import of "${candidate.filename}". The import stops where it is and its progress is discarded. Records already imported stay in your workspace.`}
        confirmLabel="Cancel import"
        cancelLabel="Keep going"
        tone="danger"
        busy={cancelling}
      />
    </Page>
  );
}
