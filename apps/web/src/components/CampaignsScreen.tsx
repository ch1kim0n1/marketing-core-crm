'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { Breadcrumbs, EmptyState, ErrorPanel, InfoTip, SkeletonRegion, SkeletonRow } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  CAMPAIGN_CHANNELS,
  CAMPAIGN_CURRENCIES,
  CAMPAIGN_SEGMENT_RELATION_TYPE_ID,
  CAMPAIGN_STATUSES,
  createObject,
  createRelation,
  formatCount,
  formatDate,
  formatMoney,
  getObject,
  labeledValue,
  listCampaignData,
  listObjectRelations,
  objectData,
  segmentFromRecord,
  segmentSummary,
  toMinorUnits,
  type CampaignListData,
  type ObjectRecord,
} from '../lib/crm.ts';
import { extractApiError } from '../lib/wizard.ts';
import { errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';

const EMPTY_CAMPAIGN_DATA: CampaignListData = { campaigns: [], segments: [], campaignTypeId: null };

function campaignName(record: ObjectRecord): string {
  const name = objectData(record).name;
  return typeof name === 'string' && name ? name : 'Untitled campaign';
}

function campaignBudgetText(record: ObjectRecord): string {
  const data = objectData(record);
  if (data.budget_minor === null || data.budget_minor === undefined) return 'No budget';
  return formatMoney(data.budget_minor, data.currency) ?? '—';
}

// ------------------------------------------------------------ create form

function CampaignCreateForm({
  data,
  onCreated,
}: {
  data: CampaignListData;
  onCreated: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [channel, setChannel] = useState('email');
  const [status, setStatus] = useState('draft');
  const [budget, setBudget] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [segmentId, setSegmentId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [apiError, setApiError] = useState<ReturnType<typeof screenError> | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 256) {
      setError('Give the campaign a name of 1 to 256 characters.');
      return;
    }
    const budgetText = budget.trim();
    const minor = budgetText ? toMinorUnits(budgetText, currency) : null;
    if (budgetText && minor === null) {
      setError('Enter a budget of 0 or more, like 500 or 1250.50.');
      return;
    }
    if (!data.campaignTypeId) {
      setError('Campaigns are not available in this workspace yet.');
      return;
    }
    setPending(true);
    setError(null);
    setApiError(null);
    setWarning(null);
    const recordData: Record<string, unknown> = {
      name: trimmed,
      channel,
      status,
    };
    if (minor !== null) {
      recordData.budget_minor = minor;
      recordData.currency = currency;
    }
    const now = new Date().toISOString();
    const optimistic: ObjectRecord = {
      id: `pending-${Date.now()}`,
      type_id: data.campaignTypeId,
      data: recordData,
      version: 1,
      source_ref: null,
      created_at: now,
      updated_at: now,
    };
    try {
      queryClient.setQueryData<CampaignListData>(['crm-campaigns'], (previous) =>
        previous ? { ...previous, campaigns: [optimistic, ...previous.campaigns] } : previous,
      );
      const created = await createObject({ type_id: data.campaignTypeId, data: recordData });
      if (segmentId) {
        try {
          await createRelation({
            relation_type_id: CAMPAIGN_SEGMENT_RELATION_TYPE_ID,
            source_id: created.id,
            target_id: segmentId,
          });
        } catch (cause) {
          setWarning(
            `The campaign was created, but the audience segment link failed: ${extractApiError(cause).message}`,
          );
        }
      }
      setName('');
      setBudget('');
      setSegmentId('');
      await queryClient.invalidateQueries({ queryKey: ['crm-campaigns'] });
      onCreated(created.id);
    } catch (cause) {
      queryClient.setQueryData<CampaignListData>(['crm-campaigns'], (previous) =>
        previous
          ? { ...previous, campaigns: previous.campaigns.filter((item) => item.id !== optimistic.id) }
          : previous,
      );
      setApiError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      id="new-campaign"
      className="bc-card bc-stack"
      aria-label="New campaign"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Text size="lg" weight="semibold">
        New campaign
      </Text>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Campaign name</Text>
        </span>
        <input
          className="bc-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Spring email series"
          maxLength={256}
        />
      </label>
      <div className="bc-grid">
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Channel</Text>
          </span>
          <select
            className="bc-select"
            value={channel}
            onChange={(event) => setChannel(event.target.value)}
          >
            {CAMPAIGN_CHANNELS.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Status</Text>
          </span>
          <select
            className="bc-select"
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            {CAMPAIGN_STATUSES.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Budget</Text>
          </span>
          <input
            className="bc-input"
            inputMode="decimal"
            value={budget}
            onChange={(event) => setBudget(event.target.value)}
            placeholder="500.00"
          />
        </label>
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Currency</Text>
          </span>
          <select
            className="bc-select"
            value={currency}
            onChange={(event) => setCurrency(event.target.value)}
          >
            {CAMPAIGN_CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <div className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">
              <label htmlFor="campaign-audience-segment">Audience segment</label>{' '}
              <InfoTip label="segment">{HELP_TEXT.segment}</InfoTip>
            </Text>
          </span>
          <select
            id="campaign-audience-segment"
            className="bc-select"
            value={segmentId}
            onChange={(event) => setSegmentId(event.target.value)}
          >
            <option value="">No segment</option>
            {data.segments.map((segment) => (
              <option key={segment.id} value={segment.id}>
                {segment.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {warning ? (
        <div className="bc-alert bc-alert-warning" role="alert">
          <Text size="sm">{warning}</Text>
        </div>
      ) : null}
      {apiError ? (
        <ErrorPanel
          title="We could not create the campaign."
          message={errorMessage(apiError)}
          details={errorDetails(apiError)}
          onRetry={() => void submit()}
        />
      ) : error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{error}</Text>
        </div>
      ) : null}

      <div className="bc-row">
        <button
          type="submit"
          className="bc-button"
          disabled={pending || !data.campaignTypeId || name.trim().length === 0}
        >
          {pending ? 'Creating…' : 'Create campaign'}
        </button>
        {data.segments.length === 0 ? (
          <Text size="sm" color="secondary">
            No segments yet.{' '}
            <a className="bc-button bc-button-secondary" href="/segments">
              Build one on the Segments page.
            </a>
          </Text>
        ) : null}
      </div>
    </form>
  );
}

// -------------------------------------------------------------- detail card

function CampaignDetail({ record, onClose }: { record: ObjectRecord; onClose: () => void }) {
  const relationsQuery = useQuery({
    queryKey: ['campaign-relations', record.id],
    queryFn: () => listObjectRelations(record.id),
    retry: false,
  });

  const segmentId = useMemo(() => {
    const relation = (relationsQuery.data ?? []).find(
      (item) => item.relation_type_id === CAMPAIGN_SEGMENT_RELATION_TYPE_ID,
    );
    return relation?.target_id ?? null;
  }, [relationsQuery.data]);

  const segmentQuery = useQuery({
    queryKey: ['campaign-audience', segmentId],
    queryFn: async () => {
      const object = await getObject(segmentId ?? '');
      return segmentFromRecord(object);
    },
    enabled: Boolean(segmentId),
    retry: false,
  });

  const data = objectData(record);
  const audience = segmentQuery.data ?? null;

  return (
    <aside className="bc-detail-panel" aria-label="Campaign details">
      <div className="bc-stack">
        <Breadcrumbs
          items={[
            { label: 'Campaigns', href: '/campaigns' },
            { label: campaignName(record) },
          ]}
        />
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="lg" weight="semibold">
            {campaignName(record)}
          </Text>
          <span className="bc-row">
            <button type="button" className="bc-detail-back bc-button bc-button-secondary" onClick={onClose}>
              Back
            </button>
            <button type="button" className="bc-detail-close bc-button bc-button-secondary" onClick={onClose}>
              Close
            </button>
          </span>
        </div>
        <dl className="bc-detail-list">
          <div style={{ display: 'contents' }}>
            <dt>Channel</dt>
            <dd>{labeledValue(CAMPAIGN_CHANNELS, data.channel)}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>Status</dt>
            <dd>{labeledValue(CAMPAIGN_STATUSES, data.status)}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>Budget</dt>
            <dd>{campaignBudgetText(record)}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>Starts</dt>
            <dd>{formatDate(data.starts_on)}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>Ends</dt>
            <dd>{formatDate(data.ends_on)}</dd>
          </div>
          <div style={{ display: 'contents' }}>
            <dt>Audience</dt>
            <dd>
              {relationsQuery.isPending ? (
                'Loading…'
              ) : relationsQuery.isError ? (
                <ErrorPanel
                  title="The audience could not be loaded."
                  message={errorMessage(screenError(relationsQuery.error))}
                  details={errorDetails(screenError(relationsQuery.error))}
                  onRetry={() => void relationsQuery.refetch()}
                />
              ) : segmentId ? (
                segmentQuery.isPending ? (
                  'Loading…'
                ) : segmentQuery.isError ? (
                  <ErrorPanel
                    title="The audience segment could not be loaded."
                    message={errorMessage(screenError(segmentQuery.error))}
                    details={errorDetails(screenError(segmentQuery.error))}
                    onRetry={() => void segmentQuery.refetch()}
                  />
                ) : !audience ? (
                  'The audience segment could not be loaded.'
                ) : (
                  <span className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
                    <span>
                      {audience.name}
                      {typeof audience.member_count === 'number'
                        ? ` · ${formatCount(audience.member_count)} ${audience.member_count === 1 ? 'member' : 'members'}`
                        : ''}
                    </span>
                    <Text size="sm" color="secondary">
                      {segmentSummary(audience.filter_ast)}
                    </Text>
                  </span>
                )
              ) : (
                'No audience segment yet.'
              )}
            </dd>
          </div>
        </dl>
        <div className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
          <Text size="sm" weight="medium">
            Spend
          </Text>
          <Text size="sm" weight="medium">
            Not tracked yet
          </Text>
          <Text size="sm" color="secondary">
            No spend data is connected to this campaign yet.
          </Text>
        </div>
        <div className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
          <Text size="sm" weight="medium">
            Performance
          </Text>
          <Text size="sm" weight="medium">
            Not tracked yet
          </Text>
          <Text size="sm" color="secondary">
            Campaign results are not measured yet.
          </Text>
        </div>
      </div>
    </aside>
  );
}

// ------------------------------------------------------------------- screen

export function CampaignsScreen() {
  const dataQuery = useQuery({
    queryKey: ['crm-campaigns'],
    queryFn: listCampaignData,
    retry: false,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const data = dataQuery.data;
  const campaigns = data?.campaigns ?? [];
  const selected = selectedId ? (campaigns.find((item) => item.id === selectedId) ?? null) : null;

  const onTableKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      setSelectedId(null);
    }
  };

  if (dataQuery.isPending) {
    return (
      <SkeletonRegion label="Loading your campaigns">
        <div className="bc-card bc-stack">
          <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
          <table className="bc-data-table" aria-hidden="true">
            <tbody>
              {Array.from({ length: 4 }, (_, index) => (
                <SkeletonRow key={index} as="tr" cells={4} />
              ))}
            </tbody>
          </table>
          <Text size="md" color="secondary">
            Loading your campaigns…
          </Text>
        </div>
      </SkeletonRegion>
    );
  }

  if (dataQuery.isError) {
    const info = screenError(dataQuery.error);
    return (
      <ErrorPanel
        title="We could not load your campaigns."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void dataQuery.refetch()}
      />
    );
  }

  return (
    <div className="bc-workspace">
      <div className="bc-stack">
        {campaigns.length === 0 ? (
          <div className="bc-card">
            <EmptyState
              title="No campaigns yet"
              description="A campaign groups an audience segment with a channel and a budget. Create your first one below."
              action={
                <a className="bc-button bc-button-secondary" href="#new-campaign">
                  Create a campaign
                </a>
              }
            />
          </div>
        ) : (
          <section className="bc-card" aria-label="Campaigns">
            <div className="bc-table-scroll">
            <table className="bc-data-table">
              <caption className="bc-muted">
                Select a campaign to see its audience, budget and dates. Click a row or press Enter to open it, Escape to
                close.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Campaign</th>
                  <th scope="col">Channel</th>
                  <th scope="col">Status</th>
                  <th scope="col">Budget</th>
                </tr>
              </thead>
              <tbody onKeyDown={onTableKeyDown}>
                {campaigns.map((record) => {
                  const recordData = objectData(record);
                  return (
                    <tr
                      key={record.id}
                      data-selected={record.id === selectedId}
                      tabIndex={record.id === selectedId ? 0 : -1}
                      aria-selected={record.id === selectedId}
                      onClick={() => setSelectedId(record.id === selectedId ? null : record.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          setSelectedId(record.id);
                        }
                      }}
                    >
                      <td>{campaignName(record)}</td>
                      <td>{labeledValue(CAMPAIGN_CHANNELS, recordData.channel)}</td>
                      <td>{labeledValue(CAMPAIGN_STATUSES, recordData.status)}</td>
                      <td>{campaignBudgetText(record)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          </section>
        )}
        <CampaignCreateForm data={data ?? EMPTY_CAMPAIGN_DATA} onCreated={setSelectedId} />
      </div>
      {selected ? <CampaignDetail record={selected} onClose={() => setSelectedId(null)} /> : null}
    </div>
  );
}
