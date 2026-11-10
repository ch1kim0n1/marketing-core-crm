'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';

import { createApi, sessionHeaders } from '../lib/api.ts';
import {
  extractApiError,
  isTerminalState,
  stepForState,
  stateLabel,
  type ApiErrorInfo,
  type ImportStatusWithMapping,
  type ProfileResponse,
  type ScreenStep,
} from '../lib/wizard.ts';
import { InspectStep } from './InspectStep.tsx';
import { MapStep } from './MapStep.tsx';
import { UploadPanel } from './ChooseStep.tsx';
import { stepStatesFor } from './ChooseStep.tsx';
import { ApproveStep, ProgressStep, ReconcileStep, ValidateStep } from './ReviewSteps.tsx';
import { WizardShell } from './WizardShell.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

function useImportStatus(importId: string) {
  return useQuery({
    queryKey: ['import-status', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}', {
        params: { path: { id: importId }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) {
        throw extractApiError(result.error);
      }
      return result.data.data as ImportStatusWithMapping;
    },
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      // Poll every 2 seconds while the worker moves the job forward. Back off
      // on repeated failures, and stop once the job waits on the user or ends.
      const failures = query.state.fetchFailureCount;
      const backoff = Math.min(2000 * 2 ** failures, 15000);
      if (!state) return backoff;
      if (isTerminalState(state) || ['REVIEW_REQUIRED', 'AWAITING_APPROVAL'].includes(state)) {
        return false;
      }
      // VALIDATED waits a beat so the check results stay readable before the
      // worker moves the job to AWAITING_APPROVAL.
      return state === 'VALIDATED' ? 4000 : backoff;
    },
    refetchIntervalInBackground: false,
  });
}

function useImportProfile(importId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['import-profile', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/profile', {
        params: { path: { id: importId }, header: await sessionHeaders() },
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

const TITLES: Record<ScreenStep, string> = {
  choose: 'Start an import',
  upload: 'Upload your file',
  inspect: 'Review what we found',
  map: 'Map your columns',
  validate: 'Check your data',
  approve: 'Approve the import',
  progress: 'Import in progress',
  reconcile: 'Import finished',
  failed: 'Import failed',
  cancelled: 'Import cancelled',
};

export function ImportWizard({ importId }: { importId: string }) {
  const statusQuery = useImportStatus(importId);
  const [forceMap, setForceMap] = useState(false);
  const statusData = statusQuery.data;
  const serverStep: ScreenStep = statusData ? stepForState(statusData.state) : 'upload';
  // forceMap only overrides the inspect screen. Once the server state moves
  // past inspect (mapping saved, validated, approved), the server step wins.
  const step: ScreenStep = forceMap && serverStep === 'inspect' ? 'map' : serverStep;
  const profileEnabled = step === 'inspect' || step === 'map';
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

  if (step === 'failed') {
    const errors = (status.errors ?? []) as { code?: string; message?: string }[];
    return (
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.failed}>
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

  if (step === 'cancelled') {
    return (
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.cancelled}>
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

  if (step === 'progress') {
    return (
      <WizardShell steps={stepStatesFor('progress')} title={TITLES.progress} description={stateLabel(status.state)}>
        <ProgressStep status={status} />
      </WizardShell>
    );
  }

  if (step === 'reconcile') {
    return (
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.reconcile}>
        <ReconcileStep importId={importId} status={status} />
      </WizardShell>
    );
  }

  if (step === 'validate') {
    return (
      <WizardShell steps={stepStatesFor('validate')} title={TITLES.validate} description="We checked every row against your mapping.">
        <ValidateStep
          importId={importId}
          jobRevision={status.job_revision}
          profile={profileQuery.data ?? null}
          onChanged={() => void statusQuery.refetch()}
        />
      </WizardShell>
    );
  }

  if (step === 'approve') {
    return (
      <WizardShell steps={stepStatesFor('approve')} title={TITLES.approve} description="Review the short codes, then approve to start the import.">
        <ApproveStep importId={importId} status={status} onChanged={() => void statusQuery.refetch()} />
      </WizardShell>
    );
  }

  if (step === 'inspect' && !forceMap) {
    return (
      <WizardShell
        steps={stepStatesFor('inspect')}
        title={TITLES.inspect}
        description="Check the tables, columns and suggested links before you map anything."
      >
        {profileQuery.isPending ? (
          <div className="bc-alert bc-alert-info" role="status">
            <Text size="sm">Reading your file…</Text>
          </div>
        ) : profileQuery.isError ? (
          <InspectError info={extractApiError(profileQuery.error) as ApiErrorInfo} onRetry={() => void profileQuery.refetch()} />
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
      title={TITLES.map}
      description="Match each source column to a field in your CRM. Nothing imports until you save and approve."
    >
      {profileQuery.isPending ? (
        <div className="bc-alert bc-alert-info" role="status">
          <Text size="sm">Loading the profile…</Text>
        </div>
      ) : profileQuery.isError ? (
        <InspectError info={extractApiError(profileQuery.error) as ApiErrorInfo} onRetry={() => void profileQuery.refetch()} />
      ) : (
        <MapStep
          importId={importId}
          profile={profileQuery.data}
          jobRevision={status.job_revision}
          artifactId={status.artifact_id}
          onChanged={() => void statusQuery.refetch()}
        />
      )}
    </WizardShell>
  );
}

function InspectError({ info, onRetry }: { info: ApiErrorInfo; onRetry: () => void }) {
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
