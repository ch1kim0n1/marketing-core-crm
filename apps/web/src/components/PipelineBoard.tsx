'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';

import { EmptyState, ErrorPanel, InfoTip, SectionLabel, SkeletonCard, SkeletonRegion, ToastProvider, useToast } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  createPipeline,
  dealStage,
  fetchAllObjects,
  fetchObjectTypes,
  formatDate,
  formatMoney,
  objectData,
  transitionDeal,
  type CrmStage,
  type ObjectRecord,
  type Schema,
  type TransitionError,
} from '../lib/crm.ts';
import { extractApiError } from '../lib/wizard.ts';
import { errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';
import { PipelineStagePicker } from './PipelineStagePicker.tsx';

// ------------------------------------------------------------------ shapes

type PipelineInfo = { id: string; name: string; stages: CrmStage[] };

type PipelineData = {
  pipelineRows: ObjectRecord[];
  dealRows: ObjectRecord[];
};

type StageColumn = {
  key: string;
  name: string;
  position: number;
  // Columns for deals whose stage is not in the pipeline are display only.
  // They are never drop targets.
  synthetic: boolean;
};

const OTHER_STAGE_KEY = '__no_stage__';

export function pipelineFromRecord(record: ObjectRecord): PipelineInfo | null {
  const data = objectData(record);
  const raw = Array.isArray(data.stages) ? data.stages : [];
  const stages = raw
    .filter(
      (stage): stage is CrmStage =>
        Boolean(stage) &&
        typeof stage === 'object' &&
        typeof (stage as CrmStage).key === 'string' &&
        typeof (stage as CrmStage).name === 'string',
    )
    .slice()
    .sort((a, b) => a.position - b.position);
  if (stages.length === 0) return null;
  return {
    id: record.id,
    name: typeof data.name === 'string' && data.name ? data.name : 'Pipeline',
    stages,
  };
}

// The contract selects the tenant's oldest pipeline for transitions.
export function selectPipeline(rows: ObjectRecord[]): PipelineInfo | null {
  let best: { info: PipelineInfo; createdAt: string } | null = null;
  for (const row of rows) {
    const info = pipelineFromRecord(row);
    if (!info) continue;
    const createdAt = row.created_at ?? '';
    if (!best || createdAt < best.createdAt || (createdAt === best.createdAt && info.id < best.info.id)) {
      best = { info, createdAt };
    }
  }
  return best?.info ?? null;
}

export function buildColumns(stages: CrmStage[], deals: ObjectRecord[]): StageColumn[] {
  const columns: StageColumn[] = stages.map((stage) => ({ ...stage, synthetic: false }));
  const known = new Set(stages.map((stage) => stage.key));
  const extras = new Map<string, StageColumn>();
  for (const deal of deals) {
    const stage = dealStage(deal);
    if (stage && known.has(stage)) continue;
    const key = stage || OTHER_STAGE_KEY;
    if (!extras.has(key)) {
      extras.set(key, {
        key,
        name: stage || 'No stage',
        position: Number.MAX_SAFE_INTEGER,
        synthetic: true,
      });
    }
  }
  return [...columns, ...[...extras.values()].sort((a, b) => a.name.localeCompare(b.name))];
}

export function dealsForColumn(deals: ObjectRecord[], column: StageColumn, knownStages: Set<string>): ObjectRecord[] {
  return deals.filter((deal) => {
    const stage = dealStage(deal);
    if (knownStages.has(stage)) return stage === column.key;
    return column.synthetic && (stage || OTHER_STAGE_KEY) === column.key;
  });
}

// A column total needs one currency across every deal in the column. Deals
// without an amount still count toward the currency check.
export function columnTotalText(columnDeals: ObjectRecord[]): string | null {
  if (columnDeals.length === 0) return null;
  const currencies = new Set<string>();
  let sawCurrency = false;
  for (const deal of columnDeals) {
    const currency = objectData(deal).currency;
    if (typeof currency === 'string' && currency) {
      currencies.add(currency);
      sawCurrency = true;
    }
  }
  if (!sawCurrency || currencies.size !== 1) return 'Mixed currencies';
  const amounts = columnDeals
    .map((deal) => objectData(deal).amount_minor)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (amounts.length === 0) return null;
  const currency = [...currencies][0]!;
  return formatMoney(amounts.reduce((sum, value) => sum + value, 0), currency);
}

// ------------------------------------------------------------------ helpers

function dealTitle(deal: ObjectRecord): string {
  const title = objectData(deal).title;
  return typeof title === 'string' && title ? title : 'Untitled deal';
}

function dealAmountText(deal: ObjectRecord): string {
  const data = objectData(deal);
  const amount = formatMoney(data.amount_minor, data.currency);
  return amount ?? 'No amount';
}

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 699px)');
    setNarrow(query.matches);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

const DEFAULT_STAGE_NAMES = ['New', 'Qualified', 'Proposal', 'Won', 'Lost'];

export function stagesFromText(text: string): Schema['PipelineCreate']['stages'] {
  const seen = new Set<string>();
  const stages: Schema['PipelineCreate']['stages'] = [];
  for (const raw of text.split(',')) {
    const name = raw.trim().slice(0, 128);
    if (!name) continue;
    let key = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!/^[a-z]/.test(key)) key = `s_${key || 'stage'}`;
    key = key.slice(0, 64);
    let unique = key;
    let suffix = 2;
    while (seen.has(unique)) {
      unique = `${key}_${suffix}`.slice(0, 64);
      suffix += 1;
    }
    seen.add(unique);
    stages.push({ key: unique, name, position: stages.length });
  }
  return stages;
}

export function defaultStages(): Schema['PipelineCreate']['stages'] {
  return stagesFromText(DEFAULT_STAGE_NAMES.join(', '));
}

// ------------------------------------------------------- create pipeline form

function PipelineCreateForm({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState('');
  const [stagesText, setStagesText] = useState(DEFAULT_STAGE_NAMES.join(', '));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (pipelineName: string, stageText: string) => {
    const stages = stagesFromText(stageText);
    if (!pipelineName.trim() || pipelineName.trim().length > 128) {
      setError('Give the pipeline a name of 1 to 128 characters.');
      return;
    }
    if (stages.length === 0 || stages.length > 30) {
      setError('Add 1 to 30 stage names, separated by commas.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      await createPipeline({ name: pipelineName.trim(), stages });
      onCreated();
    } catch (cause) {
      setError(extractApiError(cause).message);
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="bc-stack"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(name, stagesText);
      }}
    >
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Pipeline name</Text>
        </span>
        <input
          className="bc-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Sales"
          maxLength={128}
        />
      </label>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Stages, separated by commas</Text>
        </span>
        <input
          className="bc-input"
          value={stagesText}
          onChange={(event) => setStagesText(event.target.value)}
        />
      </label>
      {error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{error}</Text>
        </div>
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending}>
          {pending ? 'Creating…' : 'Create pipeline'}
        </button>
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={pending}
          onClick={() => void submit('Sales', DEFAULT_STAGE_NAMES.join(', '))}
        >
          Use the Sales starter
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------- board

type Conflict = {
  dealId: string;
  title: string;
  toStage: string;
  toStageName: string;
  current?: ObjectRecord;
};

export function PipelineBoard() {
  return (
    <ToastProvider>
      <PipelineBoardView />
    </ToastProvider>
  );
}

function PipelineBoardView() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const dataQuery = useQuery({
    queryKey: ['crm-pipeline'],
    queryFn: async (): Promise<PipelineData> => {
      const types = await fetchObjectTypes();
      const pipelineType = types.find((item) => item.key === 'pipeline');
      const dealType = types.find((item) => item.key === 'deal');
      const [pipelineRows, dealRows] = await Promise.all([
        pipelineType ? fetchAllObjects(pipelineType.id) : Promise.resolve([]),
        dealType ? fetchAllObjects(dealType.id) : Promise.resolve([]),
      ]);
      return { pipelineRows, dealRows };
    },
    retry: false,
  });

  const [viewChoice, setViewChoice] = useState<'board' | 'list' | null>(null);
  const narrow = useNarrowViewport();
  const view = viewChoice ?? (narrow ? 'list' : 'board');

  const [announcement, setAnnouncement] = useState('');
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [moveError, setMoveError] = useState<{
    dealId: string;
    title: string;
    toStage: string;
    message: string;
  } | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [dragDealId, setDragDealId] = useState<string | null>(null);
  const [dropStage, setDropStage] = useState<string | null>(null);
  const [kbMove, setKbMove] = useState<{ dealId: string; stageKey: string } | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  const data = dataQuery.data;
  const pipeline = useMemo(() => (data ? selectPipeline(data.pipelineRows) : null), [data]);
  const deals = useMemo(() => data?.dealRows ?? [], [data]);
  const dealsById = useMemo(() => new Map(deals.map((deal) => [deal.id, deal])), [deals]);

  const stageNameFor = (key: string): string =>
    pipeline?.stages.find((stage) => stage.key === key)?.name ?? key;

  const columns = useMemo(
    () => (pipeline ? buildColumns(pipeline.stages, deals) : []),
    [pipeline, deals],
  );
  const knownStages = useMemo(
    () => new Set((pipeline?.stages ?? []).map((stage) => stage.key)),
    [pipeline],
  );
  const keyboardStages = useMemo(
    () => columns.filter((column) => !column.synthetic).map((column) => column.key),
    [columns],
  );

  const updateDealRows = (updater: (rows: ObjectRecord[]) => ObjectRecord[]) => {
    queryClient.setQueryData<PipelineData>(['crm-pipeline'], (previous) =>
      previous ? { ...previous, dealRows: updater(previous.dealRows) } : previous,
    );
  };

  const setPending = (dealId: string, pending: boolean) => {
    setPendingIds((current) => {
      const next = new Set(current);
      if (pending) next.add(dealId);
      else next.delete(dealId);
      return next;
    });
  };

  const attemptMove = async (deal: ObjectRecord, toStage: string, expectedVersion?: number) => {
    if (pendingIds.has(deal.id)) return;
    const title = dealTitle(deal);
    const toStageName = stageNameFor(toStage);
    if (dealStage(deal) === toStage) {
      setAnnouncement(`${title} is already in ${toStageName}.`);
      return;
    }
    const version = expectedVersion ?? deal.version;
    const snapshot = deal;
    setPending(deal.id, true);
    setMoveError(null);
    updateDealRows((rows) =>
      rows.map((row) =>
        row.id === deal.id ? { ...row, data: { ...objectData(row), stage: toStage } } : row,
      ),
    );
    try {
      const updated = await transitionDeal(deal.id, { to_stage: toStage, expected_version: version });
      updateDealRows((rows) => rows.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)));
      setConflict((current) => (current?.dealId === deal.id ? null : current));
      setMoveError(null);
      setAnnouncement(`Moved ${title} to ${toStageName}.`);
      const fromStage = dealStage(snapshot);
      toast.show({
        message: `Moved ${title} to ${toStageName}.`,
        durationMs: 10_000,
        undo: () => void attemptMove(updated, fromStage),
      });
    } catch (cause) {
      const info = cause as TransitionError;
      if (info.code === 'VERSION_CONFLICT') {
        if (info.current) {
          const current = info.current;
          updateDealRows((rows) => rows.map((row) => (row.id === current.id ? { ...row, ...current } : row)));
        } else {
          updateDealRows((rows) => rows.map((row) => (row.id === snapshot.id ? snapshot : row)));
        }
        setConflict({
          dealId: deal.id,
          title,
          toStage,
          toStageName,
          current: info.current,
        });
        setAnnouncement(`Someone else changed ${title}.`);
      } else {
        updateDealRows((rows) => rows.map((row) => (row.id === snapshot.id ? snapshot : row)));
        setMoveError({ dealId: deal.id, title, toStage, message: info.message ?? 'Try again.' });
        setAnnouncement(`Could not move ${title}.`);
      }
    } finally {
      setPending(deal.id, false);
    }
  };

  const refreshPipeline = async () => {
    setConflict(null);
    setKbMove(null);
    setAnnouncement('Refreshing the pipeline.');
    await dataQuery.refetch();
  };

  const reapplyMove = () => {
    if (!conflict) return;
    const deal = dealsById.get(conflict.dealId);
    setConflict(null);
    if (!deal) {
      void dataQuery.refetch();
      return;
    }
    void attemptMove(deal, conflict.toStage, conflict.current?.version ?? deal.version);
  };

  const pickStage = (stageKey: string) => {
    const column = Array.from(boardRef.current?.querySelectorAll<HTMLElement>('[data-stage]') ?? []).find(
      (element) => element.dataset.stage === stageKey,
    );
    column?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'start' });
  };

  // ------------------------------------------------------------- keyboard

  const onBoardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const card = (event.target as HTMLElement).closest?.('[data-deal-card]');
    const dealId = card?.getAttribute('data-deal-id');
    const deal = dealId ? dealsById.get(dealId) : undefined;

    if (event.key === 'Escape' && kbMove) {
      event.preventDefault();
      const pickedDeal = dealsById.get(kbMove.dealId);
      const title = pickedDeal ? dealTitle(pickedDeal) : 'The deal';
      setKbMove(null);
      setAnnouncement(`Move cancelled. ${title} stays put.`);
      return;
    }
    if (!deal || pendingIds.has(deal.id)) return;

    if (kbMove?.dealId === deal.id) {
      const index = keyboardStages.indexOf(kbMove.stageKey);
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        if (keyboardStages.length === 0) return;
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const next = Math.min(Math.max(index + delta, 0), keyboardStages.length - 1);
        const key = keyboardStages[next]!;
        if (key === kbMove.stageKey) {
          setAnnouncement(`Already at the ${stageNameFor(key)} stage.`);
          return;
        }
        setKbMove({ dealId: deal.id, stageKey: key });
        setAnnouncement(`Target stage ${stageNameFor(key)}.`);
        return;
      }
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        const target = kbMove.stageKey;
        setKbMove(null);
        void attemptMove(deal, target);
        return;
      }
      return;
    }

    if ((event.key === ' ' || event.key === 'Enter') && !kbMove) {
      event.preventDefault();
      const current = dealStage(deal);
      const start = knownStages.has(current) ? current : (keyboardStages[0] ?? '');
      setKbMove({ dealId: deal.id, stageKey: start });
      setAnnouncement(
        `Picked up ${dealTitle(deal)}. Current stage ${stageNameFor(current) || 'none'}. Arrow keys choose a stage, Space drops, Escape cancels.`,
      );
    }
  };

  // ------------------------------------------------------------------ dnd

  const onDragStart = (deal: ObjectRecord) => (event: DragEvent<HTMLElement>) => {
    setDragDealId(deal.id);
    event.dataTransfer.setData('text/plain', deal.id);
    event.dataTransfer.effectAllowed = 'move';
  };

  const onColumnDragOver = (column: StageColumn) => (event: DragEvent<HTMLElement>) => {
    if (column.synthetic || !dragDealId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropStage !== column.key) setDropStage(column.key);
  };

  const onColumnDrop = (column: StageColumn) => (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    const id = dragDealId ?? event.dataTransfer.getData('text/plain');
    setDragDealId(null);
    setDropStage(null);
    const deal = dealsById.get(id);
    if (deal && !column.synthetic) void attemptMove(deal, column.key);
  };

  // ----------------------------------------------------------------- view

  if (dataQuery.isPending) {
    return (
      <SkeletonRegion label="Loading your pipeline">
        <div className="bc-card bc-stack">
          <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
          <div className="bc-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))' }}>
            {Array.from({ length: 4 }, (_, index) => (
              <SkeletonCard key={index} />
            ))}
          </div>
          <Text size="md" color="secondary">
            Loading your pipeline…
          </Text>
        </div>
      </SkeletonRegion>
    );
  }

  if (dataQuery.isError) {
    const info = screenError(dataQuery.error);
    return (
      <ErrorPanel
        title="We could not load your pipeline."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void dataQuery.refetch()}
      />
    );
  }

  if (!pipeline) {
    return (
      <div className="bc-card">
        <EmptyState
          title="No pipeline yet"
          description="A pipeline shows your deals moving through stages, from new to won. Create one to start tracking your sales work."
          action={<PipelineCreateForm onCreated={() => void dataQuery.refetch()} />}
        />
      </div>
    );
  }

  const conflictDeal = conflict ? dealsById.get(conflict.dealId) : undefined;
  const conflictCurrentStage = conflictDeal ? dealStage(conflictDeal) : '';

  return (
    <div className="bc-stack">
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <Text size="md" weight="medium">
          {pipeline.name}{' '}
          <InfoTip label="pipeline">{HELP_TEXT.pipeline}</InfoTip>
        </Text>
        <div className="bc-row" role="group" aria-label="Pipeline view">
          <button
            type="button"
            className={view === 'board' ? 'bc-button' : 'bc-button bc-button-secondary'}
            aria-pressed={view === 'board'}
            onClick={() => setViewChoice('board')}
          >
            Board
          </button>
          <button
            type="button"
            className={view === 'list' ? 'bc-button' : 'bc-button bc-button-secondary'}
            aria-pressed={view === 'list'}
            onClick={() => setViewChoice('list')}
          >
            List
          </button>
        </div>
      </div>

      <div aria-live="polite" className="bc-sr-only" data-testid="pipeline-announcer">
        {announcement}
      </div>

      {conflict ? (
        <div className="bc-alert bc-alert-warning" role="alert">
          <Text size="sm" weight="medium">
            Someone else changed this deal.
          </Text>
          <Text size="sm">
            {conflict.title} is now in {stageNameFor(conflictCurrentStage) || 'another stage'}. Your move to{' '}
            {conflict.toStageName} was not applied.
          </Text>
          <div className="bc-row">
            <button type="button" className="bc-button bc-button-secondary" onClick={() => void refreshPipeline()}>
              Refresh
            </button>
            <button
              type="button"
              className="bc-button"
              disabled={pendingIds.has(conflict.dealId)}
              onClick={reapplyMove}
            >
              Reapply my move
            </button>
          </div>
        </div>
      ) : null}

      {moveError ? (
        <ErrorPanel
          title={`${moveError.title} could not be moved.`}
          message={moveError.message}
          onRetry={() => {
            const deal = dealsById.get(moveError.dealId);
            setMoveError(null);
            if (deal) void attemptMove(deal, moveError.toStage);
          }}
        />
      ) : null}

      {view === 'board' ? (
        <>
          <PipelineStagePicker columns={columns} onPickStage={pickStage} />
          <div ref={boardRef} className="bc-pipeline-board bc-stagger" onKeyDown={onBoardKeyDown}>
          {columns.map((column) => {
            const columnDeals = dealsForColumn(deals, column, knownStages);
            const total = columnTotalText(columnDeals);
            const isDropTarget = dropStage === column.key && dragDealId !== null;
            return (
              <section
                key={column.key}
                className="bc-pipeline-column"
                data-stage={column.key}
                data-drop-target={isDropTarget || undefined}
                aria-label={`${column.name} stage, ${columnDeals.length} deals`}
                onDragOver={onColumnDragOver(column)}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropStage((current) => (current === column.key ? null : current));
                  }
                }}
                onDrop={onColumnDrop(column)}
              >
                <div className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
                  <SectionLabel>{column.name}</SectionLabel>
                  <Text size="sm" color="secondary">
                    {columnDeals.length} {columnDeals.length === 1 ? 'deal' : 'deals'}
                    {total ? ` · ${total}` : ''}
                  </Text>
                </div>
                <div className="bc-deal-list">
                  {columnDeals.length === 0 ? (
                    <Text size="sm" color="secondary">
                      No deals here
                    </Text>
                  ) : (
                    columnDeals.map((deal) => {
                      const pending = pendingIds.has(deal.id);
                      const picked = kbMove?.dealId === deal.id;
                      const closeDate = objectData(deal).expected_close;
                      return (
                        <div
                          key={deal.id}
                          className="bc-deal-card bc-lift"
                          data-deal-card
                          data-deal-id={deal.id}
                          data-picked={picked || undefined}
                          role="button"
                          tabIndex={0}
                          aria-disabled={pending || undefined}
                          draggable={!pending}
                          onDragStart={onDragStart(deal)}
                          onDragEnd={() => {
                            setDragDealId(null);
                            setDropStage(null);
                          }}
                        >
                          <div className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
                            <Text size="sm" weight="medium">
                              {dealTitle(deal)}
                            </Text>
                            <Text size="sm" color="secondary">
                              {dealAmountText(deal)}
                              {typeof closeDate === 'string' && closeDate
                                ? ` · closes ${formatDate(closeDate)}`
                                : ''}
                            </Text>
                            <span className="bc-sr-only">
                              Stage {stageNameFor(dealStage(deal))}.
                              {typeof closeDate === 'string' && closeDate ? '' : ' No expected close date.'}{' '}
                              Press Space to move.
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            );
          })}
          </div>
        </>
      ) : (
        <section className="bc-card" aria-label="Deals list">
          <Text size="sm" color="secondary">
            Use the stage menu to move a deal. The board view supports drag and drop and keyboard moves.
          </Text>
          <div className="bc-table-scroll">
          <table className="bc-data-table">
            <caption className="bc-sr-only">
              Deals in this pipeline. Use the stage menu to move a deal.
            </caption>
            <thead>
              <tr>
                <th scope="col">Deal</th>
                <th scope="col">Amount</th>
                <th scope="col">
                  Stage <InfoTip label="stage">{HELP_TEXT.stage}</InfoTip>
                </th>
                <th scope="col">Expected close</th>
              </tr>
            </thead>
            <tbody>
              {deals.map((deal) => {
                const stage = dealStage(deal);
                const closeDate = objectData(deal).expected_close;
                const stageOptions = pipeline.stages;
                const hasKnownStage = knownStages.has(stage);
                return (
                  <tr key={deal.id}>
                    <td>{dealTitle(deal)}</td>
                    <td>{dealAmountText(deal)}</td>
                    <td>
                      <select
                        className="bc-select"
                        aria-label={`Stage for ${dealTitle(deal)}`}
                        value={stage}
                        disabled={pendingIds.has(deal.id)}
                        onChange={(event) => void attemptMove(deal, event.target.value)}
                      >
                        {!hasKnownStage ? (
                          <option value={stage}>{stage || 'No stage'}</option>
                        ) : null}
                        {stageOptions.map((option) => (
                          <option key={option.key} value={option.key}>
                            {option.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>{typeof closeDate === 'string' && closeDate ? formatDate(closeDate) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          {deals.length === 0 ? (
            <Text size="sm" color="secondary">
              No deals in this pipeline yet.
            </Text>
          ) : null}
        </section>
      )}
    </div>
  );
}
