'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { EmptyState } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { useAgentPermissions } from '../../lib/agent.ts';
import {
  STARTER_PLAYBOOK_TOTAL,
  installStarterPlaybooks,
  listPlaybookRuns,
  listPlaybooks,
  playbookAppliesToLabel,
  playbookSourceLabel,
  updatePlaybook,
  type Playbook,
  type PlaybookRun,
} from '../../lib/playbooks.ts';
import { errorMessage, screenError } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard } from '../settings/shared.tsx';
import { PlaybookRunCard } from './PlaybookRunCard.tsx';
import { AddPlaybookDialog, EditStepsDialog } from './PlaybookDialogs.tsx';
import { UseOnRecordDialog } from './UseOnRecordDialog.tsx';

const TABS = [
  { key: 'open', label: 'Open' },
  { key: 'library', label: 'Library' },
] as const;

type TabKey = (typeof TABS)[number]['key'];

function starterCount(playbooks: Playbook[]): number {
  return playbooks.filter((item) => item.source === 'starter' && !item.archived).length;
}

// /playbooks: Open shows the person's running checklists, Library shows the
// workspace playbooks with install, add, edit, archive and use-on-record.

export function PlaybooksScreen() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<TabKey>('open');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [useTarget, setUseTarget] = useState<Playbook | null>(null);
  const [editTarget, setEditTarget] = useState<Playbook | null>(null);
  const [adding, setAdding] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [archiveBusyId, setArchiveBusyId] = useState<string | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const { canAdmin } = useAgentPermissions();

  const runsQuery = useQuery({
    queryKey: ['playbook-runs', 'open'],
    queryFn: () => listPlaybookRuns({ state: 'OPEN', mine: true, limit: 50 }),
    enabled: activeTab === 'open',
  });
  const libraryQuery = useQuery({
    queryKey: ['playbooks', 'all'],
    queryFn: () => listPlaybooks(true),
    enabled: activeTab === 'library',
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['playbook-runs'] });
    void queryClient.invalidateQueries({ queryKey: ['playbooks'] });
  };

  const selectTab = (index: number) => {
    const tab = TABS[index];
    if (!tab) return;
    setActiveTab(tab.key);
    tabRefs.current[index]?.focus();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((tab) => tab.key === activeTab);
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      selectTab((index + 1) % TABS.length);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectTab((index - 1 + TABS.length) % TABS.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(TABS.length - 1);
    }
  };

  const install = async () => {
    setInstallBusy(true);
    setInstallError(null);
    try {
      await installStarterPlaybooks();
      refresh();
    } catch (error) {
      setInstallError(errorMessage(screenError(error)));
    } finally {
      setInstallBusy(false);
    }
  };

  const toggleArchive = async (playbook: Playbook) => {
    setArchiveBusyId(playbook.id);
    setArchiveError(null);
    try {
      await updatePlaybook(playbook.id, { archived: !playbook.archived });
      refresh();
    } catch (error) {
      setArchiveError(errorMessage(screenError(error)));
    } finally {
      setArchiveBusyId(null);
    }
  };

  const playbooks = libraryQuery.data ?? [];
  const showInstall = canAdmin && starterCount(playbooks) < STARTER_PLAYBOOK_TOTAL;

  return (
    <div className="bc-stack">
      <div className="bc-row" role="tablist" aria-label="Playbook sections" onKeyDown={onTabKeyDown}>
        {TABS.map((tab, index) => (
          <button
            key={tab.key}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`playbooks-tab-${tab.key}`}
            aria-selected={activeTab === tab.key}
            aria-controls={`playbooks-panel-${tab.key}`}
            tabIndex={activeTab === tab.key ? 0 : -1}
            className={activeTab === tab.key ? 'bc-button' : 'bc-button bc-button-secondary'}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id="playbooks-panel-open"
        aria-labelledby="playbooks-tab-open"
        hidden={activeTab !== 'open'}
      >
        {activeTab === 'open' ? (
          <OpenRuns
            runs={runsQuery.data?.data}
            pending={runsQuery.isPending}
            error={runsQuery.isError ? runsQuery.error : null}
            onRetry={() => void runsQuery.refetch()}
            onChanged={refresh}
          />
        ) : null}
      </div>
      <div
        role="tabpanel"
        id="playbooks-panel-library"
        aria-labelledby="playbooks-tab-library"
        hidden={activeTab !== 'library'}
      >
        {activeTab === 'library' ? (
          <LibraryTab
            playbooks={libraryQuery.data}
            pending={libraryQuery.isPending}
            error={libraryQuery.isError ? libraryQuery.error : null}
            onRetry={() => void libraryQuery.refetch()}
            canAdmin={canAdmin}
            showInstall={showInstall}
            installBusy={installBusy}
            installError={installError}
            archiveBusyId={archiveBusyId}
            archiveError={archiveError}
            onInstall={() => void install()}
            onAdd={() => setAdding(true)}
            onUse={setUseTarget}
            onEdit={setEditTarget}
            onArchive={(playbook) => void toggleArchive(playbook)}
          />
        ) : null}
      </div>

      <UseOnRecordDialog
        playbook={useTarget}
        onClose={() => setUseTarget(null)}
        onStarted={() => {
          setUseTarget(null);
          refresh();
        }}
      />
      <AddPlaybookDialog
        open={adding}
        onClose={() => setAdding(false)}
        onCreated={() => {
          setAdding(false);
          refresh();
        }}
      />
      <EditStepsDialog
        playbook={editTarget}
        onClose={() => setEditTarget(null)}
        onSaved={() => {
          setEditTarget(null);
          refresh();
        }}
      />
    </div>
  );
}

// ------------------------------------------------------------------ open tab

function OpenRuns({
  runs,
  pending,
  error,
  onRetry,
  onChanged,
}: {
  runs: PlaybookRun[] | undefined;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  onChanged: () => void;
}) {
  if (pending) return <LoadingCard label="Loading your playbooks…" />;
  if (error) {
    return <LoadError error={error} title="Playbooks could not be loaded." onRetry={onRetry} />;
  }
  const rows = runs ?? [];
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No open playbooks"
        description="Start one from the Library tab or from a record."
      />
    );
  }
  return (
    <ul className="bc-stack" aria-label="Open playbook runs">
      {rows.map((run) => (
        <PlaybookRunCard key={run.id} run={run} onChanged={onChanged} />
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- library tab

function LibraryTab({
  playbooks,
  pending,
  error,
  onRetry,
  canAdmin,
  showInstall,
  installBusy,
  installError,
  archiveBusyId,
  archiveError,
  onInstall,
  onAdd,
  onUse,
  onEdit,
  onArchive,
}: {
  playbooks: Playbook[] | undefined;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  canAdmin: boolean;
  showInstall: boolean;
  installBusy: boolean;
  installError: string | null;
  archiveBusyId: string | null;
  archiveError: string | null;
  onInstall: () => void;
  onAdd: () => void;
  onUse: (playbook: Playbook) => void;
  onEdit: (playbook: Playbook) => void;
  onArchive: (playbook: Playbook) => void;
}) {
  if (pending) return <LoadingCard label="Loading the playbook library…" />;
  if (error) {
    return <LoadError error={error} title="Playbooks could not be loaded." onRetry={onRetry} />;
  }
  const rows = playbooks ?? [];
  return (
    <div className="bc-stack">
      {canAdmin ? (
        <div className="bc-row">
          {showInstall ? (
            <button type="button" className="bc-button bc-button-secondary" disabled={installBusy} onClick={onInstall}>
              {installBusy ? 'Installing…' : 'Install starter playbooks'}
            </button>
          ) : null}
          <button type="button" className="bc-button bc-button-secondary" onClick={onAdd}>
            Add playbook
          </button>
        </div>
      ) : null}
      {installError ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{installError}</Text>
        </div>
      ) : null}
      {archiveError ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{archiveError}</Text>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title="No playbooks yet"
          description={
            canAdmin
              ? 'Install the starter playbooks or add your own.'
              : 'An admin can install the starter playbooks.'
          }
        />
      ) : (
        <ul className="bc-grid" aria-label="Playbook library">
          {rows.map((playbook) => (
            <li key={playbook.id} className="bc-card bc-stack">
              <div className="bc-row">
                <Text size="md" weight="medium">
                  {playbook.title}
                </Text>
                {playbook.archived ? <span className="bc-tag">Archived</span> : null}
              </div>
              {playbook.description ? (
                <Text size="sm" color="secondary">
                  {playbook.description}
                </Text>
              ) : null}
              <Text size="sm" color="secondary">
                For {playbookAppliesToLabel(playbook.applies_to).toLowerCase()} ·{' '}
                {playbook.steps.length} {playbook.steps.length === 1 ? 'step' : 'steps'} ·{' '}
                {playbookSourceLabel(playbook.source)}
                {playbook.open_runs > 0
                  ? ` · ${playbook.open_runs} open ${playbook.open_runs === 1 ? 'run' : 'runs'}`
                  : ''}
              </Text>
              <div className="bc-row">
                {!playbook.archived ? (
                  <button
                    type="button"
                    className="bc-button bc-button-secondary"
                    onClick={() => onUse(playbook)}
                  >
                    Use on a record
                  </button>
                ) : null}
                {canAdmin && !playbook.archived ? (
                  <button
                    type="button"
                    className="bc-button bc-button-secondary"
                    onClick={() => onEdit(playbook)}
                  >
                    Edit steps
                  </button>
                ) : null}
                {canAdmin ? (
                  <button
                    type="button"
                    className="bc-button bc-button-secondary"
                    disabled={archiveBusyId === playbook.id}
                    onClick={() => onArchive(playbook)}
                  >
                    {playbook.archived ? 'Restore' : 'Archive'}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
