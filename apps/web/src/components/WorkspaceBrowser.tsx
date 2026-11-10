'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';

import { createApi, sessionHeaders } from '../lib/api.ts';
import {
  createCrmView,
  isFilterAst,
  type CrmView,
  type FilterAst,
} from '../lib/crm.ts';
import { extractApiError, type ApiErrorInfo } from '../lib/wizard.ts';
import { ContactViewsBar } from './SavedViews.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

const PAGE_SIZE = 20;

type ObjectType = { id: string; key: string; version: number; status: string };
type ObjectRecord = {
  id: string;
  type_id: string;
  data: Record<string, unknown>;
  version: number;
  source_ref: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

const TYPE_TABS = [
  { key: 'contact', label: 'Contacts' },
  { key: 'company', label: 'Companies' },
  { key: 'deal', label: 'Deals' },
] as const;

type TypeKey = (typeof TYPE_TABS)[number]['key'];

const FIELD_LABELS: Record<TypeKey, { key: string; label: string }[]> = {
  contact: [
    { key: 'name', label: 'Name' },
    { key: 'email', label: 'Email' },
    { key: 'phone', label: 'Phone' },
    { key: 'lifecycle_stage', label: 'Stage' },
    { key: 'external_id', label: 'External ID' },
  ],
  company: [
    { key: 'name', label: 'Name' },
    { key: 'domain', label: 'Domain' },
    { key: 'industry', label: 'Industry' },
    { key: 'external_id', label: 'External ID' },
  ],
  deal: [
    { key: 'title', label: 'Title' },
    { key: 'amount_minor', label: 'Amount' },
    { key: 'currency', label: 'Currency' },
    { key: 'stage', label: 'Stage' },
    { key: 'external_id', label: 'External ID' },
  ],
};

// Columns a saved contact view records: the fields the table actually shows.
const CONTACT_VIEW_COLUMNS = FIELD_LABELS.contact.slice(0, 3).map((field) => field.key);

function searchFilter(typeKey: TypeKey, query: string): FilterAst | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const fields = typeKey === 'contact' ? ['name', 'email'] : typeKey === 'company' ? ['name'] : ['title'];
  return {
    op: 'or',
    clauses: fields.map((field) => ({ field, cmp: 'contains' as const, value: q })),
  };
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function objectTitle(record: ObjectRecord, typeKey: TypeKey): string {
  const data = record.data;
  const first = FIELD_LABELS[typeKey][0];
  const value = first ? data[first.key] : undefined;
  return typeof value === 'string' && value ? value : record.id;
}

function useObjectTypes() {
  return useQuery({
    queryKey: ['object-types'],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/object-types', {
        params: { query: { status: 'published' }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return result.data.data as ObjectType[];
    },
    retry: false,
  });
}

function useObjects(
  typeKey: TypeKey,
  typeId: string | undefined,
  filter: FilterAst | null,
  cursor: string | null,
) {
  return useQuery({
    queryKey: ['objects', typeKey, typeId, cursor ?? '', filter ? JSON.stringify(filter) : ''],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/objects', {
        params: {
          query: {
            type_id: typeId ?? '',
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
            ...(filter ? { filter: JSON.stringify(filter) } : {}),
          },
          header: await sessionHeaders(),
        },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return {
        rows: result.data.data as ObjectRecord[],
        nextCursor: result.data.meta?.next_cursor ?? null,
      };
    },
    enabled: Boolean(typeId),
    retry: false,
    placeholderData: (previous) => previous,
  });
}

type RelationRecord = {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
};

function useObjectRelations(objectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['object-relations', objectId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/objects/{id}/relations', {
        params: { path: { id: objectId }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return result.data.data as RelationRecord[];
    },
    enabled,
    retry: false,
  });
}

function useLinkedObject(objectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['object', objectId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/objects/{id}', {
        params: { path: { id: objectId }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return result.data.data as ObjectRecord;
    },
    enabled,
    retry: false,
  });
}

const TYPE_LABELS: Record<string, string> = { contact: 'Contact', company: 'Company', deal: 'Deal' };

function LinkedRecord({ objectId, types }: { objectId: string; types: ObjectType[] }) {
  const query = useLinkedObject(objectId, true);
  if (query.isPending) {
    return (
      <Text size="sm" color="secondary">
        Loading…
      </Text>
    );
  }
  if (query.isError || !query.data) {
    return (
      <Text size="sm" color="secondary">
        A linked record could not be loaded.
      </Text>
    );
  }
  const record = query.data;
  const typeKey = (types.find((item) => item.id === record.type_id)?.key ?? 'contact') as TypeKey;
  const label = TYPE_LABELS[typeKey] ?? 'Record';
  return (
    <Text size="sm">
      {label}: {objectTitle(record, typeKey)}
    </Text>
  );
}

function DetailPanel({
  record,
  typeKey,
  types,
  onClose,
}: {
  record: ObjectRecord;
  typeKey: TypeKey;
  types: ObjectType[];
  onClose: () => void;
}) {
  const relationsQuery = useObjectRelations(record.id, true);
  const relations = relationsQuery.data ?? [];
  const linkedIds = relations.map((relation) =>
    relation.source_id === record.id ? relation.target_id : relation.source_id,
  );

  const sourceRef = record.source_ref;

  return (
    <aside className="bc-detail-panel" aria-label="Record details">
      <div className="bc-stack">
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="lg" weight="semibold">
            {objectTitle(record, typeKey)}
          </Text>
          <button type="button" className="bc-button bc-button-secondary" onClick={onClose} aria-label="Close details">
            Close
          </button>
        </div>
        <dl className="bc-detail-list">
          {FIELD_LABELS[typeKey].map((field) => (
            <div key={field.key} style={{ display: 'contents' }}>
              <dt>{field.label}</dt>
              <dd>{displayValue(record.data[field.key])}</dd>
            </div>
          ))}
        </dl>
        <div className="bc-stack">
          <Text size="sm" weight="medium">
            Source
          </Text>
          {sourceRef ? (
            <dl className="bc-detail-list">
              <div style={{ display: 'contents' }}>
                <dt>Import</dt>
                <dd>{String(sourceRef.import_id ?? 'unknown')}</dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Table</dt>
                <dd>{String(sourceRef.table_key ?? 'unknown')}</dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Row</dt>
                <dd>{String(sourceRef.row_number ?? 'unknown')}</dd>
              </div>
            </dl>
          ) : (
            <Text size="sm" color="secondary">
              Added by hand, not imported.
            </Text>
          )}
        </div>
        <div className="bc-stack">
          <Text size="sm" weight="medium">
            {typeKey === 'contact' ? 'Company' : typeKey === 'company' ? 'Contacts' : 'Linked records'}
          </Text>
          {relationsQuery.isPending ? (
            <Text size="sm" color="secondary">
              Loading links…
            </Text>
          ) : relationsQuery.isError ? (
            <Text size="sm" color="secondary">
              Links could not be loaded.
            </Text>
          ) : linkedIds.length > 0 ? (
            linkedIds.map((objectId) => <LinkedRecord key={objectId} objectId={objectId} types={types} />)
          ) : (
            <Text size="sm" color="secondary">
              {typeKey === 'contact' ? 'No linked company.' : 'No linked records.'}
            </Text>
          )}
        </div>
      </div>
    </aside>
  );
}

export function WorkspaceBrowser() {
  const queryClient = useQueryClient();
  const [typeKey, setTypeKey] = useState<TypeKey>('contact');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [linkedRecord, setLinkedRecord] = useState<{ record: ObjectRecord; typeKey: TypeKey } | null>(null);
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([null]);
  const [appliedView, setAppliedView] = useState<CrmView | null>(null);
  const [savingView, setSavingView] = useState(false);
  const [viewSaveError, setViewSaveError] = useState<string | null>(null);
  const tableRef = useRef<HTMLTableSectionElement>(null);
  const deepLinkHandled = useRef<string | null>(null);
  const deepLinkApplied = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setCursorHistory([null]);
    setSelectedId(null);
  }, [typeKey, debouncedSearch]);

  useEffect(() => {
    setAppliedView(null);
    setViewSaveError(null);
  }, [typeKey]);

  const typesQuery = useObjectTypes();
  const typeId = typesQuery.data?.find((item) => item.key === typeKey)?.id;
  const currentCursor = cursorHistory[cursorHistory.length - 1] ?? null;

  // Deep links from the assistant sources list and the activity log arrive as
  // /workspace?record=<id>. The record is fetched directly so the panel opens
  // even when the record is not on the loaded page.
  useEffect(() => {
    const types = typesQuery.data;
    if (!types) return;
    const recordId = new URLSearchParams(window.location.search).get('record');
    if (!recordId || deepLinkHandled.current === recordId) return;
    deepLinkHandled.current = recordId;
    deepLinkApplied.current = false;
    let cancelled = false;
    void (async () => {
      try {
        const api = createApi();
        const result = await api.GET('/v1/objects/{id}', {
          params: { path: { id: recordId }, header: await sessionHeaders() },
        });
        if (cancelled || result.error || !result.data) return;
        const record = result.data.data as ObjectRecord;
        const key = types.find((item) => item.id === record.type_id)?.key;
        if (key === 'contact' || key === 'company' || key === 'deal') {
          setLinkedRecord({ record, typeKey: key });
          setTypeKey(key);
        }
      } catch {
        // A missing or unreachable record leaves the list as it is.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [typesQuery.data]);

  // The tab reset above clears the selection when the deep link switches
  // tabs, so apply the selection only after the right tab is showing.
  useEffect(() => {
    if (!linkedRecord || deepLinkApplied.current) return;
    if (typeKey !== linkedRecord.typeKey) return;
    deepLinkApplied.current = true;
    setSelectedId(linkedRecord.record.id);
  }, [linkedRecord, typeKey]);

  // An applied view wins over the search box; typing in search clears the view
  // so the two filters never silently combine.
  const searchAst = useMemo(() => searchFilter(typeKey, debouncedSearch), [typeKey, debouncedSearch]);
  const appliedAst = useMemo(
    () =>
      typeKey === 'contact' && appliedView && isFilterAst(appliedView.filter_ast)
        ? appliedView.filter_ast
        : null,
    [typeKey, appliedView],
  );
  const activeFilter = appliedAst ?? searchAst;
  const objectsQuery = useObjects(typeKey, typeId, activeFilter, currentCursor);

  const alreadySaved = Boolean(
    appliedView &&
      appliedAst &&
      JSON.stringify(appliedAst) === JSON.stringify(appliedView.filter_ast),
  );

  const applyView = (view: CrmView | null) => {
    setAppliedView(view);
    setSearch('');
    setViewSaveError(null);
  };

  const saveView = async () => {
    if (!activeFilter || typeKey !== 'contact' || savingView) return;
    setSavingView(true);
    setViewSaveError(null);
    try {
      const created = await createCrmView({
        type: 'contact',
        filter_ast: activeFilter,
        sort: [],
        columns: CONTACT_VIEW_COLUMNS,
      });
      setAppliedView(created);
      setSearch('');
      await queryClient.invalidateQueries({ queryKey: ['crm-views'] });
    } catch (cause) {
      setViewSaveError(extractApiError(cause).message);
    } finally {
      setSavingView(false);
    }
  };

  const rows = objectsQuery.data?.rows ?? [];
  const selectedIndex = rows.findIndex((row) => row.id === selectedId);
  const selectedRow = selectedIndex >= 0 ? rows[selectedIndex] : null;
  const selected =
    selectedRow ?? (linkedRecord && linkedRecord.record.id === selectedId ? linkedRecord.record : null);
  const selectedTypeKey = selectedRow ? typeKey : (linkedRecord?.typeKey ?? typeKey);

  const moveSelection = (delta: number) => {
    if (rows.length === 0) return;
    const next = Math.min(Math.max((selectedIndex < 0 ? 0 : selectedIndex) + delta, 0), rows.length - 1);
    const row = rows[next];
    if (!row) return;
    setSelectedId(row.id);
    const element = tableRef.current?.querySelector(`tr[data-object-id="${row.id}"]`);
    element?.scrollIntoView?.({ block: 'nearest' });
  };

  const onTableKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
    } else if (event.key === 'Enter' && selected) {
      event.preventDefault();
      setSelectedId(selected.id);
    } else if (event.key === 'Escape') {
      setSelectedId(null);
    }
  };

  if (typesQuery.isPending) {
    return (
      <div className="bc-card" role="status">
        <Text size="md">Loading your workspace…</Text>
      </div>
    );
  }
  if (typesQuery.isError) {
    const info = extractApiError(typesQuery.error) as ApiErrorInfo;
    const forbidden = info.code === 'FORBIDDEN';
    return (
      <div className="bc-alert bc-alert-error" role="alert">
        <Text size="sm" weight="medium">
          {forbidden ? 'You do not have access to this workspace.' : 'We could not load your workspace.'}
        </Text>
        <Text size="sm">{info.message}</Text>
        <button type="button" className="bc-button bc-button-secondary" onClick={() => void typesQuery.refetch()}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="bc-workspace">
      <div className="bc-stack">
        <div className="bc-row" role="tablist" aria-label="Record types">
          {TYPE_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={typeKey === tab.key}
              className={typeKey === tab.key ? 'bc-button' : 'bc-button bc-button-secondary'}
              onClick={() => setTypeKey(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <label className="bc-row">
          <span className="bc-muted">
            <Text size="sm">Search</Text>
          </span>
          <input
            type="search"
            className="bc-input"
            placeholder={typeKey === 'contact' ? 'Name or email' : typeKey === 'company' ? 'Name' : 'Title'}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setAppliedView(null);
            }}
            aria-label="Search records"
          />
        </label>

        {typeKey === 'contact' ? (
          <ContactViewsBar
            activeViewId={appliedView?.id ?? null}
            canSave={Boolean(activeFilter) && !alreadySaved}
            alreadySaved={alreadySaved}
            saving={savingView}
            saveError={viewSaveError}
            onApplyView={applyView}
            onSaveView={() => void saveView()}
          />
        ) : null}

        {objectsQuery.isPending ? (
          <div className="bc-card" role="status">
            <Text size="md">Loading records…</Text>
          </div>
        ) : objectsQuery.isError ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">We could not load records.</Text>
            <button type="button" className="bc-button bc-button-secondary" onClick={() => void objectsQuery.refetch()}>
              Try again
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="bc-card">
            <Text size="md" color="secondary">
              {debouncedSearch
                ? 'No records match your search.'
                : `No ${typeKey === 'contact' ? 'contacts' : typeKey === 'company' ? 'companies' : 'deals'} yet. Import a file to add some.`}
            </Text>
          </div>
        ) : (
          <section className="bc-card" aria-label={`${typeKey} records`}>
            <table className="bc-data-table" aria-label={`${typeKey} records table`}>
              <caption className="bc-muted">
                Use arrow keys to move, Enter to open, Escape to close.
              </caption>
              <thead>
                <tr>
                  {FIELD_LABELS[typeKey].slice(0, 3).map((field) => (
                    <th key={field.key} scope="col">
                      {field.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody ref={tableRef} onKeyDown={onTableKeyDown} tabIndex={0} aria-label="Records list">
                {rows.map((row) => (
                  <tr
                    key={row.id}
                    data-object-id={row.id}
                    data-selected={row.id === selectedId}
                    tabIndex={row.id === selectedId ? 0 : -1}
                    aria-selected={row.id === selectedId}
                    onClick={() => {
                      setLinkedRecord(null);
                      setSelectedId(row.id === selectedId ? null : row.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        setSelectedId(row.id);
                      } else if (event.key === 'Escape') {
                        setSelectedId(null);
                      }
                    }}
                  >
                    {FIELD_LABELS[typeKey].slice(0, 3).map((field) => (
                      <td key={field.key}>{displayValue(row.data[field.key])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="bc-row" style={{ marginBlockStart: 'var(--t-spacing-3)' }}>
              {cursorHistory.length > 1 ? (
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  onClick={() => setCursorHistory((history) => history.slice(0, -1))}
                >
                  Previous
                </button>
              ) : null}
              {objectsQuery.data?.nextCursor ? (
                <button
                  type="button"
                  className="bc-button bc-button-secondary"
                  disabled={objectsQuery.isFetching}
                  onClick={() => {
                    const next = objectsQuery.data?.nextCursor;
                    if (next) setCursorHistory((history) => [...history, next]);
                  }}
                >
                  Next
                </button>
              ) : null}
            </div>
          </section>
        )}
      </div>

      {selected ? (
        <DetailPanel
          record={selected}
          typeKey={selectedTypeKey}
          types={typesQuery.data ?? []}
          onClose={() => {
            setLinkedRecord(null);
            setSelectedId(null);
          }}
        />
      ) : null}
    </div>
  );
}
