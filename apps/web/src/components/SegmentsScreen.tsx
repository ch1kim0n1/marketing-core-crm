'use client';

import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { EmptyState, ErrorPanel, InfoTip, SectionLabel, SkeletonRegion, SkeletonRow } from '@bc/brand';
import Link from 'next/link';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  astFromGroups,
  builderRowIssues,
  cellText,
  CONTACT_FIELDS,
  createSegment,
  emptyBuilder,
  formatCount,
  listSegmentMembers,
  listSegments,
  newBuilderGroup,
  newBuilderRow,
  objectData,
  OPERATORS,
  operatorByKey,
  segmentSummary,
  type BuilderGroup,
  type BuilderRow,
  type CrmSegment,
  type ObjectRecord,
} from '../lib/crm.ts';
import { errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';

// Rows are numbered across groups so control labels stay unique for screen
// readers and tests.
function conditionNumber(groups: BuilderGroup[], groupIndex: number, rowIndex: number): number {
  let count = 0;
  for (let index = 0; index < groupIndex; index += 1) {
    count += groups[index]?.rows.length ?? 0;
  }
  return count + rowIndex + 1;
}

// ------------------------------------------------------------- members panel

function SegmentMembers({ segment }: { segment: CrmSegment }) {
  const membersQuery = useInfiniteQuery({
    queryKey: ['crm-segment-members', segment.id],
    queryFn: ({ pageParam }) => listSegmentMembers(segment.id, pageParam),
    initialPageParam: null as string | null,
    // null ends paging; undefined is what tells react-query there is no next page.
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    retry: false,
  });

  const rows = useMemo(() => {
    const seen = new Set<string>();
    const merged: ObjectRecord[] = [];
    for (const page of membersQuery.data?.pages ?? []) {
      for (const row of page.rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        merged.push(row);
      }
    }
    return merged;
  }, [membersQuery.data]);

  const memberCount = membersQuery.data?.pages[0]?.memberCount ?? null;

  return (
    <section className="bc-card bc-stack" aria-label={`Members of ${segment.name}`}>
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <div className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
          <Text size="lg" weight="semibold">
            {segment.name}
          </Text>
          <Text size="sm" color="secondary">
            {memberCount === null
              ? 'Loading members…'
              : `${formatCount(memberCount)} ${memberCount === 1 ? 'member' : 'members'}`}
          </Text>
        </div>
        <Text size="sm" color="secondary">
          {segmentSummary(segment.filter_ast)}{' '}
          <InfoTip label="segment">{HELP_TEXT.segment}</InfoTip>
        </Text>
      </div>

      {membersQuery.isPending ? (
        <SkeletonRegion label="Loading members">
          <table className="bc-data-table" aria-hidden="true">
            <tbody>
              {Array.from({ length: 4 }, (_, index) => (
                <SkeletonRow key={index} as="tr" cells={4} />
              ))}
            </tbody>
          </table>
          <Text size="md" color="secondary">
            Loading members…
          </Text>
        </SkeletonRegion>
      ) : membersQuery.isError ? (
        <ErrorPanel
          title="We could not load the members."
          message={errorMessage(screenError(membersQuery.error))}
          details={errorDetails(screenError(membersQuery.error))}
          onRetry={() => void membersQuery.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No contacts match this segment"
          description="The rules pick contacts automatically. New matching contacts will show up here."
          action={
            <Link className="bc-button bc-button-secondary" href="/workspace">
              Open contacts
            </Link>
          }
        />
      ) : (
        <>
          <div className="bc-table-scroll">
          <table className="bc-data-table">
            <caption className="bc-muted">Contacts that match this segment, in a stable order.</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">
                  Stage <InfoTip label="lifecycle stage">{HELP_TEXT.lifecycleStage}</InfoTip>
                </th>
                <th scope="col">Source</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const data = objectData(row);
                return (
                  <tr key={row.id}>
                    <td>{cellText(data.name)}</td>
                    <td>{cellText(data.email)}</td>
                    <td>{cellText(data.lifecycle_stage)}</td>
                    <td>{cellText(data.source)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          <div className="bc-row">
            {membersQuery.hasNextPage ? (
              <button
                type="button"
                className="bc-button bc-button-secondary"
                disabled={membersQuery.isFetchingNextPage}
                onClick={() => void membersQuery.fetchNextPage()}
              >
                {membersQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </button>
            ) : null}
            <Text size="sm" color="secondary">
              Showing {formatCount(rows.length)}
              {memberCount !== null ? ` of ${formatCount(memberCount)}` : ''}
            </Text>
          </div>
        </>
      )}
    </section>
  );
}

// -------------------------------------------------------------- save form

function SegmentBuilder({ onSaved }: { onSaved: (segment: CrmSegment) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [groups, setGroups] = useState<BuilderGroup[]>(() => emptyBuilder());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [apiError, setApiError] = useState<ReturnType<typeof screenError> | null>(null);

  const ast = useMemo(() => astFromGroups(groups), [groups]);
  const issues = useMemo(() => builderRowIssues(groups), [groups]);
  const summary = segmentSummary(ast);

  const patchGroup = (groupId: string, patch: Partial<BuilderGroup>) => {
    setGroups((current) =>
      current.map((group) => (group.id === groupId ? { ...group, ...patch } : group)),
    );
  };

  const patchRow = (groupId: string, rowId: string, patch: Partial<BuilderRow>) => {
    setGroups((current) =>
      current.map((group) =>
        group.id === groupId
          ? { ...group, rows: group.rows.map((row) => (row.id === rowId ? { ...row, ...patch } : row)) }
          : group,
      ),
    );
  };

  const addRow = (groupId: string) => {
    setGroups((current) =>
      current.map((group) =>
        group.id === groupId ? { ...group, rows: [...group.rows, newBuilderRow()] } : group,
      ),
    );
  };

  const removeRow = (groupId: string, rowId: string) => {
    setGroups((current) =>
      current.map((group) =>
        group.id === groupId ? { ...group, rows: group.rows.filter((row) => row.id !== rowId) } : group,
      ),
    );
  };

  const addGroup = () => {
    setGroups((current) => [...current, newBuilderGroup()]);
  };

  const removeGroup = (groupId: string) => {
    setGroups((current) => (current.length > 1 ? current.filter((group) => group.id !== groupId) : current));
  };

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 128) {
      setError('Give the segment a name of 1 to 128 characters.');
      return;
    }
    if (issues.length > 0) {
      setError(issues[0] ?? 'Finish the conditions first.');
      return;
    }
    if (!ast) {
      setError('Add at least one condition.');
      return;
    }
    setPending(true);
    setError(null);
    setApiError(null);
    const optimistic: CrmSegment = {
      id: `pending-${Date.now()}`,
      name: trimmed,
      filter_ast: ast,
      member_count: 0,
    };
    queryClient.setQueryData<CrmSegment[]>(['crm-segments'], (previous) =>
      previous ? [...previous, optimistic] : [optimistic],
    );
    try {
      const segment = await createSegment({ name: trimmed, filter_ast: ast });
      await queryClient.invalidateQueries({ queryKey: ['crm-segments'] });
      setName('');
      setGroups(emptyBuilder());
      onSaved(segment);
    } catch (cause) {
      queryClient.setQueryData<CrmSegment[]>(['crm-segments'], (previous) =>
        previous?.filter((item) => item.id !== optimistic.id),
      );
      setApiError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  const canSave = !pending && issues.length === 0 && name.trim().length > 0 && name.trim().length <= 128;

  return (
    <form
      id="new-segment"
      className="bc-card bc-stack"
      aria-label="New segment"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <span className="bc-row">
        <SectionLabel>New segment</SectionLabel>
        <InfoTip label="segment">{HELP_TEXT.segment}</InfoTip>
      </span>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Segment name</Text>
        </span>
        <input
          className="bc-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Qualified contacts"
          maxLength={128}
        />
      </label>

      {groups.map((group, groupIndex) => (
        <fieldset
          key={group.id}
          className="bc-stack"
          style={{
            border: '1px solid var(--t-border-color-light)',
            borderRadius: 'var(--t-border-radius-md)',
            gap: 'var(--t-spacing-3)',
            padding: 'var(--t-spacing-3)',
          }}
        >
          <legend>
            <Text size="sm" weight="medium">
              Group {groupIndex + 1}
            </Text>
          </legend>
          <div className="bc-row">
            <label className="bc-row">
              <span className="bc-muted">
                <Text size="sm">Combine</Text>
              </span>
              <select
                className="bc-select"
                aria-label={`How to combine conditions in group ${groupIndex + 1}`}
                value={group.op}
                onChange={(event) =>
                  patchGroup(group.id, { op: event.target.value === 'or' ? 'or' : 'and' })
                }
              >
                <option value="and">Match all of these</option>
                <option value="or">Match any of these</option>
              </select>
            </label>
            {groups.length > 1 ? (
              <button
                type="button"
                className="bc-button bc-button-secondary"
                onClick={() => removeGroup(group.id)}
              >
                Remove group {groupIndex + 1}
              </button>
            ) : null}
          </div>
          {group.rows.map((row, rowIndex) => {
            const number = conditionNumber(groups, groupIndex, rowIndex);
            const needsValue = operatorByKey(row.operator).needsValue;
            return (
              <div
                key={row.id}
                className="bc-row"
                role="group"
                aria-label={`Condition ${number} in group ${groupIndex + 1}`}
              >
                <select
                  className="bc-select"
                  aria-label={`Field for condition ${number}`}
                  value={row.field}
                  onChange={(event) => patchRow(group.id, row.id, { field: event.target.value })}
                >
                  <option value="">Choose a field</option>
                  {CONTACT_FIELDS.map((field) => (
                    <option key={field.key} value={field.key}>
                      {field.label}
                    </option>
                  ))}
                </select>
                <select
                  className="bc-select"
                  aria-label={`Operator for condition ${number}`}
                  value={row.operator}
                  onChange={(event) =>
                    patchRow(group.id, row.id, {
                      operator: event.target.value as BuilderRow['operator'],
                    })
                  }
                >
                  {OPERATORS.map((operator) => (
                    <option key={operator.key} value={operator.key}>
                      {operator.label}
                    </option>
                  ))}
                </select>
                {needsValue ? (
                  <input
                    className="bc-input"
                    style={{ flex: '1 1 10rem' }}
                    aria-label={`Value for condition ${number}`}
                    value={row.value}
                    onChange={(event) => patchRow(group.id, row.id, { value: event.target.value })}
                    placeholder="Value"
                  />
                ) : (
                  <span className="bc-muted">
                    <Text size="sm">No value needed</Text>
                  </span>
                )}
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  aria-label={`Remove condition ${number}`}
                  onClick={() => removeRow(group.id, row.id)}
                >
                  Remove
                </button>
              </div>
            );
          })}
          <div>
            <button
              type="button"
              className="bc-button bc-button-secondary"
              onClick={() => addRow(group.id)}
            >
              Add condition
            </button>
          </div>
        </fieldset>
      ))}

      <div className="bc-row">
        <button type="button" className="bc-button bc-button-secondary" onClick={addGroup}>
          Add group
        </button>
        <Text size="sm" color="secondary">
          Groups are always combined with AND.
        </Text>
      </div>

      <div aria-live="polite">
        <Text size="sm" color="secondary">
          {summary}
        </Text>
      </div>

      {issues.length > 0 ? (
        <ul className="bc-muted" aria-label="Conditions to finish">
          {issues.map((issue) => (
            <li key={issue}>
              <Text size="sm">{issue}</Text>
            </li>
          ))}
        </ul>
      ) : null}

      {apiError ? (
        <ErrorPanel
          title="We could not save the segment."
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
        <button type="submit" className="bc-button" disabled={!canSave}>
          {pending ? 'Saving…' : 'Save segment'}
        </button>
      </div>
    </form>
  );
}

// -------------------------------------------------------------------- list

function SegmentList({
  segments,
  onOpen,
}: {
  segments: CrmSegment[];
  onOpen: (segment: CrmSegment) => void;
}) {
  if (segments.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState
          title="No segments yet"
          description="A segment is a saved set of rules that picks contacts, like everyone whose stage is qualified."
          action={
            <a className="bc-button" href="#new-segment">
              Create a segment
            </a>
          }
        />
      </div>
    );
  }
  return (
    <section className="bc-card" aria-label="Saved segments">
      <div className="bc-table-scroll">
      <table className="bc-data-table">
        <caption className="bc-muted">Saved segments in this workspace.</caption>
        <thead>
          <tr>
            <th scope="col">Segment</th>
            <th scope="col">Members</th>
            <th scope="col">Criteria</th>
            <th scope="col">
              <span className="bc-sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {segments.map((segment) => (
            <tr key={segment.id}>
              <td>{segment.name}</td>
              <td>{segment.member_count === undefined ? '—' : formatCount(segment.member_count)}</td>
              <td>
                <Text size="sm" color="secondary">
                  {segmentSummary(segment.filter_ast)}
                </Text>
              </td>
              <td>
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  onClick={() => onOpen(segment)}
                >
                  Open
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------- screen

export function SegmentsScreen() {
  const segmentsQuery = useQuery({
    queryKey: ['crm-segments'],
    queryFn: listSegments,
    retry: false,
  });
  const [openSegment, setOpenSegment] = useState<CrmSegment | null>(null);

  const segments = segmentsQuery.data ?? [];

  if (segmentsQuery.isPending) {
    return (
      <SkeletonRegion label="Loading your segments">
        <div className="bc-card bc-stack">
          <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
          <table className="bc-data-table" aria-hidden="true">
            <tbody>
              {Array.from({ length: 3 }, (_, index) => (
                <SkeletonRow key={index} as="tr" cells={4} />
              ))}
            </tbody>
          </table>
          <Text size="md" color="secondary">
            Loading your segments…
          </Text>
        </div>
      </SkeletonRegion>
    );
  }

  if (segmentsQuery.isError) {
    const info = screenError(segmentsQuery.error);
    return (
      <ErrorPanel
        title="We could not load your segments."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void segmentsQuery.refetch()}
      />
    );
  }

  return (
    <div className="bc-stack">
      <SegmentList segments={segments} onOpen={setOpenSegment} />
      <SegmentBuilder onSaved={setOpenSegment} />
      {openSegment ? <SegmentMembers segment={openSegment} /> : null}
    </div>
  );
}
