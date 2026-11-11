'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { EmptyState } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  actorEmailMap,
  formatDateTime,
  getManagementSummary,
  personLabel,
  recentActivityText,
  roleLabel,
  type ManagementSummary,
} from '../../lib/agent.ts';
import { LoadError, LoadingCard, SectionHeader } from '../settings/shared.tsx';

const DAY_OPTIONS = [7, 30, 90] as const;

function StatCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="bc-card bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      <Text size="xl" weight="semibold">
        {value.toLocaleString('en-US')}
      </Text>
      <Text size="sm" color="secondary">
        {label}
      </Text>
    </div>
  );
}

function PeopleTable({ summary }: { summary: ManagementSummary }) {
  if (summary.people.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState title="No people yet" description="Members of this workspace will show up here." />
      </div>
    );
  }
  return (
    <section className="bc-card" aria-label="People">
      <SectionHeader
        title="People"
        tipLabel="people"
        tip="Everyone who can sign in, their role, and how much they did in this period."
      />
      <table className="bc-stack-table">
        <caption className="bc-muted">People in this workspace and their activity.</caption>
        <thead>
          <tr>
            <th scope="col">Person</th>
            <th scope="col">Role</th>
            <th scope="col">Actions</th>
            <th scope="col">Last active</th>
          </tr>
        </thead>
        <tbody>
          {summary.people.map((person) => (
            <tr key={person.principal_id}>
              <td data-label="Person">{personLabel(person)}</td>
              <td data-label="Role">{roleLabel(person.role)}</td>
              <td data-label="Actions">{person.actions.toLocaleString('en-US')}</td>
              <td data-label="Last active">
                {person.last_active_at ? formatDateTime(person.last_active_at) : 'No activity yet'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function AgentWork({ summary }: { summary: ManagementSummary }) {
  const agent = summary.agent;
  return (
    <section className="bc-card bc-stack" aria-label="Agent work">
      <SectionHeader
        title="Agent work"
        tipLabel="agent work"
        tip="What the assistant proposed, ran, failed at, and what ran by itself."
      />
      <div className="bc-grid">
        <StatCard label="Plans waiting" value={agent.pending} />
        <StatCard label="Plans proposed" value={agent.proposed} />
        <StatCard label="Plans executed" value={agent.executed} />
        <StatCard label="Plans failed" value={agent.failed} />
        <StatCard label="Plans rejected" value={agent.rejected} />
        <StatCard label="Steps run automatically" value={agent.auto_steps} />
      </div>
    </section>
  );
}

function ImportsAndRecords({ summary }: { summary: ManagementSummary }) {
  return (
    <section className="bc-card bc-stack" aria-label="Imports and records">
      <SectionHeader
        title="Imports and records"
        tipLabel="imports and records"
        tip="Import jobs and record changes in this period."
      />
      <div className="bc-grid">
        <StatCard label="Imports running" value={summary.imports.running} />
        <StatCard label="Imports completed" value={summary.imports.completed} />
        <StatCard label="Imports failed" value={summary.imports.failed} />
        <StatCard label="Records created" value={summary.records.created} />
        <StatCard label="Records updated" value={summary.records.updated} />
        <StatCard label="Records archived" value={summary.records.archived} />
      </div>
    </section>
  );
}

function RecentActivity({ summary }: { summary: ManagementSummary }) {
  const emailFor = useMemo(() => {
    const map = actorEmailMap(summary.people);
    return (principalId: string) => map.get(principalId) ?? null;
  }, [summary.people]);

  return (
    <section className="bc-card bc-stack" aria-label="Recent activity">
      <SectionHeader
        title="Recent activity"
        tipLabel="recent activity"
        tip="The newest actions in this workspace."
      />
      {summary.recent.length === 0 ? (
        <Text size="sm" color="secondary">
          No activity in this period.
        </Text>
      ) : (
        <ul className="bc-stack" style={{ gap: 'var(--t-spacing-2)', listStyle: 'none', margin: 0, padding: 0 }}>
          {summary.recent.map((event, index) => (
            <li key={`${event.at}-${index}`}>
              <Text size="sm">
                <Text size="sm" color="secondary">
                  {formatDateTime(event.at)} ·{' '}
                </Text>
                {recentActivityText(event, emailFor)}
              </Text>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function OverviewScreen() {
  const [days, setDays] = useState<number>(30);
  const summaryQuery = useQuery({
    queryKey: ['management-summary', days],
    queryFn: () => getManagementSummary(days),
    retry: false,
    placeholderData: keepPreviousData,
  });

  const summary = summaryQuery.data;

  return (
    <div className="bc-stack">
      <div className="bc-row">
        <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
          <span className="bc-muted">
            <Text size="sm">Show the last</Text>
          </span>
          <select
            className="bc-input"
            aria-label="Time range"
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            {DAY_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option} days
              </option>
            ))}
          </select>
        </label>
      </div>

      {summaryQuery.isPending ? <LoadingCard label="Loading the overview…" /> : null}
      {summaryQuery.isError ? (
        <LoadError
          error={summaryQuery.error}
          title="We could not load the overview."
          onRetry={() => void summaryQuery.refetch()}
        />
      ) : null}
      {summary ? (
        <>
          <PeopleTable summary={summary} />
          <AgentWork summary={summary} />
          <ImportsAndRecords summary={summary} />
          <RecentActivity summary={summary} />
        </>
      ) : null}
    </div>
  );
}
