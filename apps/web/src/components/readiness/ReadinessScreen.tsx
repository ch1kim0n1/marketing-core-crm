'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { memberHasCapability, useAgentPermissions } from '../../lib/agent.ts';
import {
  getReadinessReport,
  readinessLevelLabel,
  saveReadinessSnapshot,
  type ReadinessReport,
} from '../../lib/connectors.ts';
import { formatDateTime } from '../../lib/settings.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { LoadError, LoadingCard, SectionHeader } from '../settings/shared.tsx';
import { AreaCard } from './AreaCard.tsx';
import { LevelDots } from './LevelDots.tsx';

function OverallCard({ report }: { report: ReadinessReport }) {
  return (
    <section className="bc-card bc-stack" aria-label="Overall readiness">
      <SectionHeader
        title="Overall"
        tipLabel="readiness"
        tip="A fixed score from 1 to 5 built from the six areas below. It describes the data as it is now, not a prediction."
      />
      <div className="bc-row" style={{ alignItems: 'center', gap: 'var(--t-spacing-3)' }}>
        <Text size="xl" weight="semibold">
          {report.overall_label}
        </Text>
        <LevelDots level={report.overall_level} label={report.overall_label} />
      </div>
      <Text size="sm" color="secondary">
        Computed {formatDateTime(report.generated_at)}
      </Text>
    </section>
  );
}

function SnapshotCard({
  report,
  canSave,
}: {
  report: ReadinessReport;
  canSave: boolean;
}) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const onSave = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await saveReadinessSnapshot();
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: ['readiness-report'] });
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="bc-card bc-stack" aria-label="Snapshot">
      <SectionHeader
        title="Trend"
        tipLabel="trend"
        tip="Save the current levels to compare later. Only levels are stored, never record values."
      />
      {canSave ? (
        <div className="bc-row">
          <button
            type="button"
            className="bc-button"
            disabled={pending}
            onClick={() => void onSave()}
          >
            {pending ? 'Saving…' : 'Save snapshot'}
          </button>
          {saved ? (
            <Text size="sm" color="secondary" role="status">
              Snapshot saved.
            </Text>
          ) : null}
        </div>
      ) : (
        <Text size="sm" color="secondary">
          Only people who can see the activity log can save snapshots.
        </Text>
      )}
      {error ? (
        <ErrorPanel
          title="The snapshot was not saved."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      {report.history.length === 0 ? (
        <Text size="sm" color="secondary">
          No snapshots yet.
        </Text>
      ) : (
        <ul className="bc-stack" style={{ gap: 'var(--t-spacing-1)', margin: 0, paddingInlineStart: 'var(--t-spacing-4)' }}>
          {report.history.map((snapshot) => (
            <li key={snapshot.id}>
              <Text size="sm">
                {formatDateTime(snapshot.created_at)}: overall{' '}
                {snapshot.overall_level === null ? 'No data' : `level ${snapshot.overall_level} of 5`}
                {readinessLevelLabel(snapshot.overall_level) !== 'No data'
                  ? ` (${readinessLevelLabel(snapshot.overall_level)})`
                  : ''}
              </Text>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ReadinessScreen() {
  const reportQuery = useQuery({
    queryKey: ['readiness-report'],
    queryFn: getReadinessReport,
    retry: false,
  });
  const permissions = useAgentPermissions();
  const ownMember = permissions.ownMember;
  // Same fail-open convention as the settings panels: when the person cannot
  // be identified the button stays and the API answers 403 with its own text.
  const canSave = ownMember === undefined || memberHasCapability(ownMember, 'audit:read');

  if (reportQuery.isPending) {
    return <LoadingCard label="Scoring the workspace…" />;
  }
  if (reportQuery.isError) {
    return (
      <LoadError
        error={reportQuery.error}
        title="We could not score the workspace."
        onRetry={() => void reportQuery.refetch()}
      />
    );
  }
  const report = reportQuery.data;
  if (!report) {
    return (
      <div className="bc-card">
        <EmptyState title="No report" description="The readiness report was empty." />
      </div>
    );
  }

  return (
    <div className="bc-stack">
      <OverallCard report={report} />
      <SnapshotCard report={report} canSave={canSave} />
      {report.areas.map((area) => (
        <AreaCard key={area.key} area={area} />
      ))}
    </div>
  );
}
