'use client';

import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import Link from 'next/link';

import { CopyButton, EmptyState, ErrorPanel, InfoTip, SectionLabel, ShortId } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  auditSentence,
  auditTargetHref,
  capabilitiesText,
  createExport,
  exportStateHint,
  exportStateLabel,
  formatDateTime,
  getExport,
  listAuditEvents,
  listWorkspaceMembers,
  roleLabel,
  shortActorId,
  type AuditEventRow,
  type ExportJob,
} from '../lib/settings.ts';
import { formatDate } from '../lib/crm.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';
import { ApiKeysPanel } from './settings/ApiKeysPanel.tsx';
import { CustomFieldsPanel } from './settings/CustomFieldsPanel.tsx';
import { ModelKeyPanel } from './settings/ModelKeyPanel.tsx';
import { WebhooksPanel } from './settings/WebhooksPanel.tsx';

// ------------------------------------------------------------------- shared

function LoadingCard({ label }: { label: string }) {
  return (
    <div className="bc-card bc-stack" role="status">
      <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
      <div className="bc-skeleton" style={{ blockSize: '8rem' }} />
      <Text size="md" color="secondary">
        {label}
      </Text>
    </div>
  );
}

function LoadError({
  error,
  title,
  onRetry,
}: {
  error: unknown;
  title: string;
  onRetry: () => void;
}) {
  const info = screenError(error);
  return (
    <ErrorPanel
      title={title}
      message={errorMessage(info)}
      details={errorDetails(info)}
      onRetry={onRetry}
    />
  );
}

// ------------------------------------------------------------------- export

const EXPORT_POLL_MS = 2000;
const EXPORT_MAX_POLL_MS = 30_000;

type ExportFormat = 'jsonl' | 'csv_bundle';

function ExportPanel() {
  const [format, setFormat] = useState<ExportFormat>('jsonl');
  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeRelations, setIncludeRelations] = useState(true);
  const [job, setJob] = useState<ExportJob | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);

  const start = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      setJob(
        await createExport({
          format,
          include_schema: includeSchema,
          include_relations: includeRelations,
        }),
      );
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  const jobId = job?.id ?? null;
  const jobState = job?.state ?? null;

  // Poll while the job is queued or running. A failed poll backs off
  // exponentially up to EXPORT_MAX_POLL_MS; a good poll resets the wait.
  useEffect(() => {
    if (!jobId || (jobState !== 'QUEUED' && jobState !== 'RUNNING')) return;
    let cancelled = false;
    let timer: number | undefined;
    let failures = 0;
    const schedule = (delay: number) => {
      timer = window.setTimeout(() => void poll(), delay);
    };
    const poll = async () => {
      try {
        const next = await getExport(jobId);
        failures = 0;
        if (cancelled) return;
        setJob(next);
        if (next.state === 'QUEUED' || next.state === 'RUNNING') schedule(EXPORT_POLL_MS);
      } catch {
        if (cancelled) return;
        failures += 1;
        schedule(Math.min(EXPORT_POLL_MS * 2 ** failures, EXPORT_MAX_POLL_MS));
      }
    };
    schedule(EXPORT_POLL_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [jobId, jobState]);

  const contents = [
    format === 'jsonl' ? 'objects.jsonl, one JSON object per record' : 'one CSV file per record type',
    includeRelations
      ? format === 'jsonl'
        ? 'relations.jsonl for the links between records'
        : 'relations.csv for the links between records'
      : null,
    includeSchema ? 'the data model' : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <div className="bc-stack">
      <form
        className="bc-card bc-stack"
        aria-label="New export"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <SectionLabel>Start an export</SectionLabel>
        <fieldset
          className="bc-stack"
          style={{
            border: '1px solid var(--t-border-color-light)',
            borderRadius: 'var(--t-border-radius-md)',
            gap: 'var(--t-spacing-2)',
            padding: 'var(--t-spacing-3)',
          }}
        >
          <legend>
            <Text size="sm" weight="medium">
              Format
            </Text>
          </legend>
          <label className="bc-row">
            <input
              type="radio"
              name="export-format"
              checked={format === 'jsonl'}
              onChange={() => setFormat('jsonl')}
            />
            <span>
              <Text size="sm">JSON lines</Text>
            </span>
          </label>
          <label className="bc-row">
            <input
              type="radio"
              name="export-format"
              checked={format === 'csv_bundle'}
              onChange={() => setFormat('csv_bundle')}
            />
            <span>
              <Text size="sm">CSV files</Text>
            </span>
          </label>
        </fieldset>
        <label className="bc-row">
          <input
            type="checkbox"
            checked={includeSchema}
            onChange={(event) => setIncludeSchema(event.target.checked)}
          />
          <span>
            <Text size="sm">Include the data model</Text>
          </span>
        </label>
        <label className="bc-row">
          <input
            type="checkbox"
            checked={includeRelations}
            onChange={(event) => setIncludeRelations(event.target.checked)}
          />
          <span>
            <Text size="sm">Include the links between records</Text>
          </span>
        </label>
        <Text size="sm" color="secondary">
          The download is a zip file with {contents}.{' '}
          <InfoTip label="export manifest">{HELP_TEXT.exportManifest}</InfoTip>
        </Text>
        {error ? (
          <ErrorPanel
            title="We could not start the export."
            message={errorMessage(error)}
            details={errorDetails(error)}
            onRetry={() => void start()}
          />
        ) : null}
        <div className="bc-row">
          <button type="submit" className="bc-button" disabled={pending}>
            {pending ? 'Starting…' : 'Start export'}
          </button>
        </div>
      </form>

      {job ? (
        <section className="bc-card bc-stack" aria-label="Export status" aria-live="polite">
          <div className="bc-row" style={{ justifyContent: 'space-between' }}>
            <Text size="md" weight="semibold">
              {exportStateLabel(job.state)}
            </Text>
            <Text size="sm" color="secondary">
              Export <ShortId value={job.id} chars={8} />
            </Text>
          </div>
          <Text size="sm" color="secondary">
            {exportStateHint(job.state)}
          </Text>
          {job.state === 'READY' && job.download_url ? (
            <div className="bc-stack" style={{ gap: 'var(--t-spacing-2)' }}>
              <div className="bc-row">
                <a
                  className="bc-button"
                  href={job.download_url}
                  download={`business-core-export-${job.id}.zip`}
                >
                  Download export
                </a>
                {job.checksum_sha256 ? (
                  <CopyButton value={job.checksum_sha256} label="Copy checksum" display="text" />
                ) : null}
              </div>
              {job.checksum_sha256 ? (
                <Text size="sm" color="secondary">
                  Checksum: {job.checksum_sha256.slice(0, 16)}…
                </Text>
              ) : null}
              {job.expires_at ? (
                <Text size="sm" color="secondary">
                  The download link expires {formatDateTime(job.expires_at)}.
                </Text>
              ) : null}
            </div>
          ) : null}
          {job.state === 'FAILED' || job.state === 'EXPIRED' ? (
            <div className="bc-row">
              <button type="button" className="bc-button" onClick={() => void start()} disabled={pending}>
                {pending ? 'Starting…' : 'Start a new export'}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------- team access

function TeamPanel() {
  const membersQuery = useQuery({
    queryKey: ['workspace-members'],
    queryFn: listWorkspaceMembers,
    retry: false,
  });

  if (membersQuery.isPending) {
    return <LoadingCard label="Loading your team…" />;
  }
  if (membersQuery.isError) {
    return (
      <LoadError
        error={membersQuery.error}
        title="We could not load your team."
        onRetry={() => void membersQuery.refetch()}
      />
    );
  }
  const members = membersQuery.data ?? [];
  if (members.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState
          title="No members found"
          description="This workspace does not list any members yet."
        />
      </div>
    );
  }
  return (
    <div className="bc-stack">
      <section className="bc-card" aria-label="Workspace members">
        <div className="bc-table-scroll">
        <table className="bc-data-table">
          <caption className="bc-muted">People with access to this workspace.</caption>
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">
                What they can do <InfoTip label="capability">{HELP_TEXT.capability}</InfoTip>
              </th>
              <th scope="col">Member since</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.principal_id}>
                <td>{roleLabel(member.role)}</td>
                <td>{capabilitiesText(member.capabilities)}</td>
                <td>{formatDate(member.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </section>
      <Text size="sm" color="secondary">
        Roles are managed by the workspace owner for now.
      </Text>
    </div>
  );
}

// ------------------------------------------------------------- activity log

function ActivityPanel() {
  const auditQuery = useInfiniteQuery({
    queryKey: ['audit-events'],
    queryFn: ({ pageParam }) => listAuditEvents(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    retry: false,
  });

  if (auditQuery.isPending) {
    return <LoadingCard label="Loading the activity log…" />;
  }
  if (auditQuery.isError) {
    return (
      <LoadError
        error={auditQuery.error}
        title="We could not load the activity log."
        onRetry={() => void auditQuery.refetch()}
      />
    );
  }

  const seen = new Set<string>();
  const rows: AuditEventRow[] = [];
  for (const page of auditQuery.data?.pages ?? []) {
    for (const row of page.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState
          title="No activity yet"
          description="Actions in this workspace will show up here."
        />
      </div>
    );
  }

  return (
    <div className="bc-stack">
      <section className="bc-card" aria-label="Activity log">
        <div className="bc-table-scroll">
        <table className="bc-data-table">
          <caption className="bc-muted">Recent actions in this workspace, newest first.</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Who</th>
              <th scope="col">What happened</th>
              <th scope="col">Record</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const href = auditTargetHref(row);
              return (
                <tr key={row.id}>
                  <td>{formatDateTime(row.created_at)}</td>
                  <td>{shortActorId(row.actor_id)}</td>
                  <td>{auditSentence(row)}</td>
                  <td>
                    {href ? (
                      <Link className="bc-button bc-button-secondary" href={href}>Open</Link>
                    ) : (
                      <Text size="sm" color="secondary">
                        —
                      </Text>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </section>
      <div className="bc-row">
        {auditQuery.hasNextPage ? (
          <button
            type="button"
            className="bc-button bc-button-secondary"
            disabled={auditQuery.isFetchingNextPage}
            onClick={() => void auditQuery.fetchNextPage()}
          >
            {auditQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        ) : null}
        <Text size="sm" color="secondary">
          Showing {rows.length} events
        </Text>
      </div>
    </div>
  );
}

// -------------------------------------------------------------------- tabs

const SETTINGS_TABS = [
  { key: 'export', label: 'Export', panel: ExportPanel },
  { key: 'team', label: 'Team and access', panel: TeamPanel },
  { key: 'activity', label: 'Activity log', panel: ActivityPanel },
  { key: 'custom-fields', label: 'Custom fields', panel: CustomFieldsPanel },
  { key: 'api-keys', label: 'API keys', panel: ApiKeysPanel },
  { key: 'webhooks', label: 'Webhooks', panel: WebhooksPanel },
  { key: 'ai-key', label: 'AI provider key', panel: ModelKeyPanel },
] as const;

type SettingsTabKey = (typeof SETTINGS_TABS)[number]['key'];

export function SettingsScreen() {
  const [tab, setTab] = useState<SettingsTabKey>('export');
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = SETTINGS_TABS.findIndex((item) => item.key === tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % SETTINGS_TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = SETTINGS_TABS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const target = SETTINGS_TABS[next];
    if (!target) return;
    setTab(target.key);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="bc-stack">
      <div className="bc-row" role="tablist" aria-label="Settings sections" onKeyDown={onTabKeyDown}>
        {SETTINGS_TABS.map((item, index) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            id={`settings-tab-${item.key}`}
            aria-selected={tab === item.key}
            aria-controls={`settings-panel-${item.key}`}
            tabIndex={tab === item.key ? 0 : -1}
            ref={(element) => {
              tabRefs.current[index] = element;
            }}
            className={tab === item.key ? 'bc-button' : 'bc-button bc-button-secondary'}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {SETTINGS_TABS.map((item) => {
        const Panel = item.panel;
        return (
          <div
            key={item.key}
            role="tabpanel"
            id={`settings-panel-${item.key}`}
            aria-labelledby={`settings-tab-${item.key}`}
            hidden={tab !== item.key}
          >
            <Panel />
          </div>
        );
      })}
    </div>
  );
}
