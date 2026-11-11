'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { listConnectorProviders, type ConnectorProvider } from '../../lib/connectors.ts';
import {
  SETUP_POLL_MS,
  getSetupRun,
  listSetupRuns,
  runOneClickSetup,
  undoSetupRun,
  type SetupRun,
  type SetupStage,
} from '../../lib/setup.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { SourcePicker, estimatedImports, stageMessage } from './SourcePicker.tsx';
import { SetupProgress } from './SetupProgress.tsx';
import { SetupResult } from './SetupResult.tsx';

type Phase = 'pick' | 'working' | 'progress' | 'result';

// The /setup screen: pick files and providers, run the one-click setup, watch
// it work, then see the result with undo and earlier runs.

export function SetupScreen() {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>('pick');
  const [files, setFiles] = useState<File[]>([]);
  const [selectedProviders, setSelectedProviders] = useState<ConnectorProvider[]>([]);
  const [stage, setStage] = useState<SetupStage>('files');
  const [run, setRun] = useState<SetupRun | null>(null);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  const providersQuery = useQuery({
    queryKey: ['setup-providers'],
    queryFn: listConnectorProviders,
  });
  const providers = providersQuery.data ?? [];

  const earlierQuery = useQuery({
    queryKey: ['setup-runs'],
    queryFn: () => listSetupRuns(10),
    enabled: phase === 'result' && run !== null,
  });
  const earlierRuns = (earlierQuery.data ?? []).filter((item) => item.id !== run?.id);

  const total = estimatedImports(files.length, selectedProviders.length);
  const canStart = total > 0 && total <= 10 && phase === 'pick';

  const refreshEarlier = () => {
    void queryClient.invalidateQueries({ queryKey: ['setup-runs'] });
  };

  const focusHeading = useCallback((node: HTMLHeadingElement | null) => {
    headingRef.current = node;
    node?.focus();
  }, []);

  const start = async () => {
    if (!canStart) return;
    setPhase('working');
    setError(null);
    setStage('files');
    const result = await runOneClickSetup({
      files,
      providers: selectedProviders,
      onStage: setStage,
    });
    if (!result.ok) {
      setError({ code: 'SETUP_FAILED', message: result.message });
      setPhase('pick');
      return;
    }
    setRun(result.run);
    if (result.run.state === 'RUNNING') {
      setPhase('progress');
    } else {
      setPhase('result');
      refreshEarlier();
    }
  };

  // Poll the run while it works; each read also advances the mock worker.
  useEffect(() => {
    if (phase !== 'progress' || run === null) return;
    const runId = run.id;
    let stopped = false;
    const finish = (next: SetupRun) => {
      setRun(next);
      setError(null);
      if (next.state !== 'RUNNING') {
        setPhase('result');
        void queryClient.invalidateQueries({ queryKey: ['setup-runs'] });
      }
    };
    const tick = async () => {
      try {
        finish(await getSetupRun(runId));
      } catch (err) {
        if (!stopped) setError(screenError(err));
      }
    };
    const timer = setInterval(() => void tick(), SETUP_POLL_MS);
    void tick();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase, run?.id, queryClient]);

  const onUndo = async () => {
    if (!run) return;
    setUndoBusy(true);
    setError(null);
    try {
      const undone = await undoSetupRun(run.id);
      setRun(undone);
      refreshEarlier();
    } catch (err) {
      setError(screenError(err));
    } finally {
      setUndoBusy(false);
    }
  };

  const onViewRun = async (target: SetupRun) => {
    setError(null);
    try {
      const next = await getSetupRun(target.id);
      setRun(next);
      setPhase(next.state === 'RUNNING' ? 'progress' : 'result');
    } catch (err) {
      setError(screenError(err));
    }
  };

  const toggleProvider = (provider: ConnectorProvider, checked: boolean) => {
    setSelectedProviders((current) =>
      checked ? [...current, provider] : current.filter((item) => item !== provider),
    );
  };

  if (phase === 'pick' || phase === 'working') {
    return (
      <div className="bc-stack">
        {error ? (
          <ErrorPanel
            title="The setup did not start"
            message={errorMessage(error)}
            details={errorDetails(error)}
            onRetry={() => void start()}
          />
        ) : null}
        {providersQuery.isError ? (
          <ErrorPanel
            title="Could not load your connections"
            message={errorMessage(screenError(providersQuery.error))}
            details={errorDetails(screenError(providersQuery.error))}
            onRetry={() => void providersQuery.refetch()}
          />
        ) : null}
        <div className="bc-card bc-stack">
          <SourcePicker
            files={files}
            onFilesChange={setFiles}
            providers={providers}
            selectedProviders={selectedProviders}
            onToggleProvider={toggleProvider}
            disabled={phase === 'working'}
          />
          {phase === 'working' ? (
            <div className="bc-alert bc-alert-info" role="status">
              <Text size="sm">{stageMessage(stage)}</Text>
            </div>
          ) : null}
          <div className="bc-row">
            <button type="button" className="bc-button" disabled={!canStart} onClick={() => void start()}>
              Set up my CRM
            </button>
            {canStart ? (
              <Text size="sm" color="secondary">
                {total} {total === 1 ? 'import' : 'imports'} will be created
              </Text>
            ) : null}
          </div>
        </div>
        <p>
          <Link href="/">Prefer to check every step? Use the guided import.</Link>
        </p>
      </div>
    );
  }

  if (phase === 'progress' && run) {
    return (
      <div className="bc-stack">
        <div className="bc-card bc-stack">
          <h2 style={{ margin: 0 }}>Setting up your CRM</h2>
          <div className="bc-alert bc-alert-info" role="status">
            <Text size="sm">Working through your imports. This page updates by itself.</Text>
          </div>
        </div>
        {error ? (
          <ErrorPanel
            title="Could not read the latest progress"
            message={errorMessage(error)}
            details={errorDetails(error)}
            onRetry={() => {
              setError(null);
              void getSetupRun(run.id)
                .then((next) => {
                  setRun(next);
                  if (next.state !== 'RUNNING') {
                    setPhase('result');
                    refreshEarlier();
                  }
                })
                .catch((err) => setError(screenError(err)));
            }}
          />
        ) : null}
        <SetupProgress items={run.items} />
      </div>
    );
  }

  if (run) {
    return (
      <div className="bc-stack">
        {error ? (
          <ErrorPanel
            title="Something did not go through"
            message={errorMessage(error)}
            details={errorDetails(error)}
            onRetry={() => setError(null)}
          />
        ) : null}
        <SetupResult
          key={run.id}
          run={run}
          earlierRuns={earlierRuns}
          onUndo={() => void onUndo()}
          undoBusy={undoBusy}
          onViewRun={(target) => void onViewRun(target)}
          headingRef={focusHeading}
        />
      </div>
    );
  }

  return null;
}
