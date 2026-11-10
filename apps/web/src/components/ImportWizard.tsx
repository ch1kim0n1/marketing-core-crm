'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';

import { createApi, workspaceHeaders } from '../lib/api.ts';
import {
  extractApiError,
  stepForState,
  WIZARD_STEPS,
  type ApiErrorInfo,
  type ProfileResponse,
  type ReconciliationView,
} from '../lib/wizard.ts';
import { InspectStep } from './InspectStep.tsx';
import { MapStep } from './MapStep.tsx';
import { UploadPanel } from './ChooseStep.tsx';
import { stepStatesFor } from './ChooseStep.tsx';
import { WizardShell } from './WizardShell.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

function useImportStatus(importId: string) {
  return useQuery({
    queryKey: ['import-status', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}', {
        params: { path: { id: importId }, header: workspaceHeaders() },
      });
      if (result.error || !result.data) {
        throw extractApiError(result.error);
      }
      return result.data.data;
    },
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === 'MAPPING_REVIEW' || state === 'VALIDATED' ? false : 4000;
    },
  });
}

function useImportProfile(importId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['import-profile', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/profile', {
        params: { path: { id: importId }, header: workspaceHeaders() },
      });
      if (result.error || !result.data) {
        throw extractApiError(result.error);
      }
      return result.data.data as ProfileResponse;
    },
    enabled,
    retry: false,
  });
}

function useReconciliation(importId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['import-reconciliation', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/reconciliation', {
        params: { path: { id: importId }, header: workspaceHeaders() },
      });
      if (result.error || !result.data) return null;
      return result.data.data as ReconciliationView;
    },
    enabled,
    retry: false,
  });
}

function DonePanel({ importId }: { importId: string }) {
  const reconciliationQuery = useReconciliation(importId, true);
  const data = reconciliationQuery.data;
  return (
    <div className="bc-card bc-stack">
      <Text size="md" weight="semibold">
        Import finished
      </Text>
      {reconciliationQuery.isPending ? (
        <Text size="sm" color="secondary">
          Loading the summary…
        </Text>
      ) : data ? (
        <Text size="sm">
          {data.imported} records imported, {data.quarantined} set aside, {data.relations_created} links created
          {data.unresolved_relations > 0 ? `, ${data.unresolved_relations} links unresolved` : ''}.
        </Text>
      ) : (
        <Text size="sm" color="secondary">
          The summary is not available yet.
        </Text>
      )}
      <div className="bc-row">
        <Link className="bc-button" href="/workspace">
          Open workspace
        </Link>
        <Link className="bc-button bc-button-secondary" href="/">
          Start another import
        </Link>
      </div>
    </div>
  );
}

export function ImportWizard({ importId }: { importId: string }) {
  const statusQuery = useImportStatus(importId);
  const [forceMap, setForceMap] = useState(false);
  const statusData = statusQuery.data;
  const serverStep = statusData ? stepForState(statusData.state) : 'upload';
  const profileEnabled = serverStep === 'inspect' || serverStep === 'map';
  const profileQuery = useImportProfile(importId, profileEnabled);

  if (statusQuery.isPending) {
    return (
      <WizardShell steps={stepStatesFor('upload')} title="Loading your import">
        <div className="bc-alert bc-alert-info" role="status">
          <Text size="sm">Checking import status…</Text>
        </div>
      </WizardShell>
    );
  }

  if (statusQuery.isError) {
    const info = extractApiError(statusQuery.error) as ApiErrorInfo;
    return (
      <WizardShell steps={stepStatesFor('choose')} title="Import not found">
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm" weight="medium">
            {info.code === 'NOT_FOUND' ? 'This import does not exist.' : 'Something went wrong.'}
          </Text>
          <Text size="sm">{info.message}</Text>
        </div>
        <div className="bc-row">
          <Link className="bc-button" href="/">
            Back to start
          </Link>
        </div>
      </WizardShell>
    );
  }

  const status = statusQuery.data!;
  const step = serverStep;

  if (step === 'done') {
    return (
      <WizardShell steps={WIZARD_STEPS.map((s) => ({ key: s.key, label: s.label, state: 'completed' as const }))} title="Import">
        <DonePanel importId={importId} />
      </WizardShell>
    );
  }

  if (status.state === 'CANCELLED') {
    return (
      <WizardShell steps={stepStatesFor('map')} title="Import cancelled">
        <div className="bc-alert bc-alert-warning" role="status">
          <Text size="sm">This import was cancelled. Start a new import to try again.</Text>
        </div>
        <div className="bc-row">
          <Link className="bc-button" href="/">
            Start over
          </Link>
        </div>
      </WizardShell>
    );
  }

  if (status.state === 'FAILED') {
    const errors = (status.errors ?? []) as { code?: string; message?: string }[];
    return (
      <WizardShell steps={stepStatesFor('inspect')} title="Import failed">
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm" weight="medium">
            This file could not be imported.
          </Text>
          {errors.map((item, index) => (
            <Text key={index} size="sm">
              {item.code}: {item.message}
            </Text>
          ))}
        </div>
        <div className="bc-row">
          <Link className="bc-button" href="/">
            Start over
          </Link>
        </div>
      </WizardShell>
    );
  }

  if (step === 'upload') {
    return (
      <WizardShell
        steps={stepStatesFor('upload')}
        title="Finish your upload"
        description="The import was created but the upload did not finish. Pick the file again to continue."
      >
        <UploadPanel onDone={() => void statusQuery.refetch()} />
      </WizardShell>
    );
  }

  if (step === 'inspect' && !forceMap) {
    return (
      <WizardShell
        steps={stepStatesFor('inspect')}
        title="Review what we found"
        description="Check the tables, columns and suggested links before you map anything."
      >
        {profileQuery.isPending ? (
          <div className="bc-alert bc-alert-info" role="status">
            <Text size="sm">Reading your file…</Text>
          </div>
        ) : profileQuery.isError ? (
          <InspectError info={extractApiError(profileQuery.error) as ApiErrorInfo} importId={importId} onRetry={() => void profileQuery.refetch()} />
        ) : (
          <InspectStep profile={profileQuery.data} onContinue={() => setForceMap(true)} />
        )}
      </WizardShell>
    );
  }

  // Map step needs the profile for drafts.
  return (
    <WizardShell
      steps={stepStatesFor(forceMap || step === 'map' ? 'map' : 'inspect')}
      title="Map your columns"
      description="Match each source column to a field in your CRM. Nothing imports until you save and approve."
    >
      {profileQuery.isPending ? (
        <div className="bc-alert bc-alert-info" role="status">
          <Text size="sm">Loading the profile…</Text>
        </div>
      ) : profileQuery.isError ? (
        <InspectError info={extractApiError(profileQuery.error) as ApiErrorInfo} importId={importId} onRetry={() => void profileQuery.refetch()} />
      ) : (
        <MapStep importId={importId} profile={profileQuery.data} onSaved={() => void statusQuery.refetch()} />
      )}
    </WizardShell>
  );
}

function InspectError({ info, onRetry }: { info: ApiErrorInfo; importId: string; onRetry: () => void }) {
  return (
    <div className="bc-alert bc-alert-error" role="alert">
      <Text size="sm" weight="medium">
        We could not read this file.
      </Text>
      <Text size="sm">
        {info.code}: {info.message}
      </Text>
      <div className="bc-row">
        <button type="button" className="bc-button bc-button-secondary" onClick={onRetry}>
          Try again
        </button>
      </div>
    </div>
  );
}
