'use client';

import { SkeletonCard, SkeletonRegion } from '@bc/brand';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { createApi, sessionHeaders } from '../lib/api.ts';
import { rememberLastImport } from '../lib/import/resume.ts';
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
import { ImportErrorPanel } from './import/ImportErrorPanel.tsx';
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
  // Lets the approve step send the person back to the mapping screen (for
  // example from the duplicate warning) while the server still reports a
  // later state.
  const [mapOverride, setMapOverride] = useState(false);
  const statusData = statusQuery.data;
  const serverStep: ScreenStep = statusData ? stepForState(statusData.state) : 'upload';
  // forceMap only overrides the inspect screen. mapOverride covers inspect,
  // validate and approve. Once the server state moves past mapping on its own
  // (saved, validated, approved), the server step wins again.
  const step: ScreenStep =
    forceMap && serverStep === 'inspect'
      ? 'map'
      : mapOverride && (serverStep === 'inspect' || serverStep === 'validate' || serverStep === 'approve')
        ? 'map'
        : serverStep;
  useEffect(() => {
    if (serverStep === 'map' || serverStep === 'progress' || serverStep === 'reconcile') {
      setMapOverride(false);
    }
  }, [serverStep]);
  const profileEnabled = step === 'inspect' || step === 'map' || step === 'reconcile';
  const profileQuery = useImportProfile(importId, profileEnabled);

  useEffect(() => {
    if (statusData?.filename) {
      rememberLastImport({ id: importId, filename: statusData.filename });
    }
  }, [importId, statusData?.filename]);

  const filename = statusData?.filename;
  const crumbs = [
    { label: 'Import', href: '/' },
    { label: filename ?? 'Import' },
  ] as const;
  // replace with usePageTitle after M9 merge
  const documentTitle = filename ? `${TITLES[step]}: ${filename}` : TITLES[step];

  if (statusQuery.isPending) {
    return (
      <WizardShell steps={stepStatesFor('upload')} title="Loading your import" breadcrumbs={crumbs}>
        <SkeletonRegion label="Checking import status">
          <div className="bc-stack">
            <SkeletonCard />
            <SkeletonCard />
          </div>
        </SkeletonRegion>
      </WizardShell>
    );
  }

  if (statusQuery.isError) {
    const info = extractApiError(statusQuery.error) as ApiErrorInfo;
    return (
      <WizardShell steps={stepStatesFor('choose')} title="Import not found" breadcrumbs={crumbs}>
        <ImportErrorPanel
          title={info.code === 'NOT_FOUND' ? 'This import does not exist.' : 'Something went wrong.'}
          error={info}
          onRetry={() => void statusQuery.refetch()}
        />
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
    const first = errors[0];
    return (
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.failed} breadcrumbs={crumbs} documentTitle={documentTitle}>
        <ImportErrorPanel
          title="This file could not be imported."
          error={{
            code: first?.code ?? 'IMPORT_FAILED',
            message: first?.message ?? 'The import stopped before it finished.',
          }}
        >
          {errors.length > 1 ? (
            <ul>
              {errors.slice(1).map((item, index) => (
                <li key={index}>
                  <Text size="xs" color="secondary">
                    {item.code}: {item.message}
                  </Text>
                </li>
              ))}
            </ul>
          ) : null}
        </ImportErrorPanel>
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
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.cancelled} breadcrumbs={crumbs} documentTitle={documentTitle}>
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
        breadcrumbs={crumbs}
        documentTitle={documentTitle}
      >
        <UploadPanel onDone={() => void statusQuery.refetch()} />
      </WizardShell>
    );
  }

  if (step === 'progress') {
    return (
      <WizardShell
        steps={stepStatesFor('progress')}
        title={TITLES.progress}
        description={stateLabel(status.state)}
        breadcrumbs={crumbs}
        documentTitle={documentTitle}
      >
        <ProgressStep status={status} />
      </WizardShell>
    );
  }

  if (step === 'reconcile') {
    return (
      <WizardShell steps={stepStatesFor('reconcile')} title={TITLES.reconcile} breadcrumbs={crumbs} documentTitle={documentTitle}>
        <ReconcileStep
          importId={importId}
          status={status}
          fileHash={profileQuery.data?.artifact_sha256}
        />
      </WizardShell>
    );
  }

  if (step === 'validate') {
    return (
      <WizardShell
        steps={stepStatesFor('validate')}
        title={TITLES.validate}
        description="We checked every row against your mapping."
        breadcrumbs={crumbs}
        documentTitle={documentTitle}
      >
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
      <WizardShell
        steps={stepStatesFor('approve')}
        title={TITLES.approve}
        description="Review the short codes, then approve to start the import."
        breadcrumbs={crumbs}
        documentTitle={documentTitle}
      >
        <ApproveStep
          importId={importId}
          status={status}
          onChanged={() => void statusQuery.refetch()}
          onChangeMatchKey={() => setMapOverride(true)}
        />
      </WizardShell>
    );
  }

  if (step === 'inspect' && !forceMap && !mapOverride) {
    return (
      <WizardShell
        steps={stepStatesFor('inspect')}
        title={TITLES.inspect}
        description="Check the tables, columns and suggested links before you map anything."
        breadcrumbs={crumbs}
        documentTitle={documentTitle}
      >
        {profileQuery.isPending ? (
          <SkeletonRegion label="Reading your file">
            <div className="bc-stack">
              <SkeletonCard />
              <SkeletonCard />
            </div>
          </SkeletonRegion>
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
      steps={stepStatesFor(step === 'map' || forceMap || mapOverride ? 'map' : 'inspect')}
      title={TITLES.map}
      description="Match each source column to a field in your CRM. Nothing imports until you save and approve."
      breadcrumbs={crumbs}
      documentTitle={documentTitle}
    >
      {profileQuery.isPending ? (
        <SkeletonRegion label="Loading the profile">
          <div className="bc-stack">
            <SkeletonCard />
            <SkeletonCard />
          </div>
        </SkeletonRegion>
      ) : profileQuery.isError ? (
        <InspectError info={extractApiError(profileQuery.error) as ApiErrorInfo} onRetry={() => void profileQuery.refetch()} />
      ) : (
        <MapStep
          importId={importId}
          profile={profileQuery.data}
          jobRevision={status.job_revision}
          artifactId={status.artifact_id}
          onChanged={() => {
            setMapOverride(false);
            setForceMap(false);
            void statusQuery.refetch();
          }}
        />
      )}
    </WizardShell>
  );
}

function InspectError({ info, onRetry }: { info: ApiErrorInfo; onRetry: () => void }) {
  return <ImportErrorPanel title="We could not read this file." error={info} onRetry={onRetry} />;
}
