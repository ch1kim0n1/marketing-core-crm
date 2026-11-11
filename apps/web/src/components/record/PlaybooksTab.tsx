'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { EmptyState } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { recordTypeLabel } from '../../lib/crm.ts';
import {
  listPlaybookRuns,
  listPlaybooks,
  startPlaybookRun,
} from '../../lib/playbooks.ts';
import { errorMessage, screenError } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard } from '../settings/shared.tsx';
import { PlaybookRunCard } from '../playbooks/PlaybookRunCard.tsx';

// The Playbooks tab inside the record panel: runs on this record plus a
// picker to start a playbook that fits the record's type.

export function PlaybooksTab({ objectId, typeKey }: { objectId: string; typeKey: string }) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const runsQuery = useQuery({
    queryKey: ['playbook-runs', 'record', objectId],
    queryFn: () => listPlaybookRuns({ object_id: objectId, limit: 20 }),
  });
  const playbooksQuery = useQuery({
    queryKey: ['playbooks', 'active'],
    queryFn: () => listPlaybooks(false),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['playbook-runs'] });
    void queryClient.invalidateQueries({ queryKey: ['playbooks'] });
  };

  const eligible = (playbooksQuery.data ?? []).filter(
    (playbook) => playbook.applies_to === null || playbook.applies_to === typeKey,
  );

  const start = async () => {
    const playbook = eligible.find((item) => item.id === selectedId);
    if (!playbook || busy) return;
    setBusy(true);
    setStartError(null);
    try {
      await startPlaybookRun(playbook.id, { object_id: objectId });
      setSelectedId('');
      refresh();
    } catch (error) {
      setStartError(errorMessage(screenError(error)));
    } finally {
      setBusy(false);
    }
  };

  const runs = runsQuery.data?.data ?? [];

  return (
    <div className="bc-stack">
      {playbooksQuery.isPending ? null : eligible.length > 0 ? (
        <div className="bc-card bc-stack">
          <div>
            <label htmlFor="record-playbook-pick">
              <Text size="sm" weight="medium">
                Start a playbook
              </Text>
            </label>
            <div className="bc-row">
              <select
                id="record-playbook-pick"
                className="bc-select"
                value={selectedId}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                <option value="">Pick a playbook…</option>
                {eligible.map((playbook) => (
                  <option key={playbook.id} value={playbook.id}>
                    {playbook.title}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="bc-button"
                disabled={selectedId === '' || busy}
                onClick={() => void start()}
              >
                {busy ? 'Starting…' : 'Start'}
              </button>
            </div>
            <Text size="sm" color="secondary">
              Playbooks for {recordTypeLabel(typeKey)} records and any record.
            </Text>
          </div>
          {startError ? (
            <div className="bc-alert bc-alert-error" role="alert">
              <Text size="sm">{startError}</Text>
            </div>
          ) : null}
        </div>
      ) : null}

      {runsQuery.isPending ? (
        <LoadingCard label="Loading playbook runs…" />
      ) : runsQuery.isError ? (
        <LoadError
          error={runsQuery.error}
          title="Playbook runs could not be loaded."
          onRetry={() => void runsQuery.refetch()}
        />
      ) : runs.length === 0 ? (
        <EmptyState
          title="No playbooks on this record"
          description="Start one above to keep a checklist here."
        />
      ) : (
        <ul className="bc-stack" aria-label="Playbook runs on this record">
          {runs.map((run) => (
            <PlaybookRunCard key={run.id} run={run} onChanged={refresh} />
          ))}
        </ul>
      )}
    </div>
  );
}
