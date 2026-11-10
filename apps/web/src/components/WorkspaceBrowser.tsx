'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Breadcrumbs,
  ConfirmDialog,
  copyText,
  EmptyState,
  ErrorPanel,
  InfoTip,
  ShortId,
  SkeletonRegion,
  SkeletonRow,
  ToastProvider,
  useToast,
} from '@bc/brand';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { createApi, sessionHeaders } from '../lib/api.ts';
import {
  archiveObject,
  combineFilters,
  createCrmView,
  filterAstFromRows,
  isFilterAst,
  restoreObject,
  type CrmView,
  type FilterAst,
  type ObjectRecord,
} from '../lib/crm.ts';
import {
  archivedObjectsVersion,
  isObjectArchived,
  subscribeArchivedObjects,
} from '../lib/screens/archived.ts';
import {
  clearSelection,
  EMPTY_SELECTION,
  isSelected,
  rangeSelect,
  selectionCount,
  setPageSelection,
  toggleRow,
  type BulkSelection,
} from '../lib/screens/bulkSelect.ts';
import { apiError, errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';
import { copyEmailsText, downloadCsv, rowsToCsv } from '../lib/screens/rows.ts';
import {
  loadTablePrefs,
  saveTablePrefs,
  type TableDensity,
} from '../lib/screens/tablePrefs.ts';
import { saveViewName } from '../lib/screens/viewNames.ts';
import { BulkBar } from './screens/BulkBar.tsx';
import { ContactViewsBar } from './SavedViews.tsx';
import { FilterBar, type FilterRow } from './screens/FilterBar.tsx';
import { TableControls } from './screens/TableControls.tsx';

const PAGE_SIZE = 20;

type ObjectType = { id: string; key: string; version: number; status: string };
type RelationRecord = {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
};

const TYPE_TABS = [
  { key: 'contact', label: 'Contacts' },
  { key: 'company', label: 'Companies' },
  { key: 'deal', label: 'Deals' },
] as const;

type TypeKey = (typeof TYPE_TABS)[number]['key'];

const TYPE_NOUNS: Record<TypeKey, { one: string; many: string }> = {
  contact: { one: 'contact', many: 'contacts' },
  company: { one: 'company', many: 'companies' },
  deal: { one: 'deal', many: 'deals' },
};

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
      if (result.error || !result.data) throw apiError(result.error, result.response?.status);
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
      if (result.error || !result.data) throw apiError(result.error, result.response?.status);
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

function useObjectRelations(objectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['object-relations', objectId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/objects/{id}/relations', {
        params: { path: { id: objectId }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) throw apiError(result.error, result.response?.status);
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
      if (result.error || !result.data) throw apiError(result.error, result.response?.status);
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

type ArchiveTarget = { id: string; version: number; label: string };

function DetailPanel({
  record,
  typeKey,
  types,
  onClose,
  onArchive,
}: {
  record: ObjectRecord;
  typeKey: TypeKey;
  types: ObjectType[];
  onClose: () => void;
  onArchive?: (target: ArchiveTarget) => void;
}) {
  const relationsQuery = useObjectRelations(record.id, true);
  const relations = relationsQuery.data ?? [];
  const linkedIds = relations.map((relation) =>
    relation.source_id === record.id ? relation.target_id : relation.source_id,
  );

  const sourceRef = record.source_ref;
  const title = objectTitle(record, typeKey);

  return (
    <aside className="bc-detail-panel" aria-label="Record details">
      <div className="bc-stack">
        <Breadcrumbs
          items={[
            { label: 'Workspace', href: '/workspace' },
            { label: TYPE_LABELS[typeKey] ?? 'Record' },
            { label: title },
          ]}
        />
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="lg" weight="semibold">
            {title}
          </Text>
          <button type="button" className="bc-button bc-button-secondary" onClick={onClose} aria-label="Close details">
            Close
          </button>
        </div>
        <dl className="bc-detail-list">
          <div style={{ display: 'contents' }}>
            <dt>Record ID</dt>
            <dd>
              <ShortId value={record.id} />
            </dd>
          </div>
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
        {onArchive ? (
          <div className="bc-row">
            <button
              type="button"
              className="bc-button bc-button-secondary"
              onClick={() => onArchive({ id: record.id, version: record.version, label: title })}
            >
              Archive record
            </button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function defaultColumns(typeKey: TypeKey): string[] {
  return FIELD_LABELS[typeKey].slice(0, 3).map((field) => field.key);
}

function RecordsSkeleton({ cells, rows = 6 }: { cells: number; rows?: number }) {
  return (
    <SkeletonRegion label="Loading records">
      <table className="bc-data-table" aria-hidden="true">
        <tbody>
          {Array.from({ length: rows }, (_, index) => (
            <SkeletonRow key={index} as="tr" cells={cells} />
          ))}
        </tbody>
      </table>
    </SkeletonRegion>
  );
}

export function WorkspaceBrowser() {
  return (
    <ToastProvider>
      <WorkspaceBrowserView />
    </ToastProvider>
  );
}

function WorkspaceBrowserView() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [typeKey, setTypeKey] = useState<TypeKey>('contact');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filterRows, setFilterRows] = useState<FilterRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [linkedRecord, setLinkedRecord] = useState<{ record: ObjectRecord; typeKey: TypeKey } | null>(null);
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([null]);
  const [appliedView, setAppliedView] = useState<CrmView | null>(null);
  const [savingView, setSavingView] = useState(false);
  const [viewSaveError, setViewSaveError] = useState<string | null>(null);
  const [columns, setColumns] = useState<string[] | null>(null);
  const [density, setDensity] = useState<TableDensity>('comfortable');
  const [selection, setSelection] = useState<BulkSelection>(EMPTY_SELECTION);
  const [archivePrompt, setArchivePrompt] = useState<{
    targets: ArchiveTarget[];
    nounOne: string;
    nounMany: string;
  } | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveRetry, setArchiveRetry] = useState<ArchiveTarget[] | null>(null);
  const tableRef = useRef<HTMLTableSectionElement>(null);
  const deepLinkHandled = useRef<string | null>(null);
  const deepLinkApplied = useRef(false);

  // Re-render when the mock archive overlay changes so archived rows hide.
  useSyncExternalStore(subscribeArchivedObjects, archivedObjectsVersion, () => 0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setCursorHistory([null]);
    setSelectedId(null);
    setSelection(clearSelection());
  }, [typeKey, debouncedSearch]);

  // Selection is per page: paging clears it so counts and actions never mix
  // rows the user can no longer see.
  useEffect(() => {
    setSelection(clearSelection());
  }, [cursorHistory]);

  useEffect(() => {
    setAppliedView(null);
    setViewSaveError(null);
  }, [typeKey]);

  // Table preferences are remembered per record type.
  useEffect(() => {
    const prefs = loadTablePrefs(typeKey);
    setColumns(prefs.columns);
    setDensity(prefs.density);
  }, [typeKey]);

  const persistPrefs = (nextColumns: string[] | null, nextDensity: TableDensity) => {
    saveTablePrefs(typeKey, { columns: nextColumns, density: nextDensity });
  };

  const changeColumns = (next: string[] | null) => {
    setColumns(next);
    persistPrefs(next, density);
  };

  const changeDensity = (next: TableDensity) => {
    setDensity(next);
    persistPrefs(columns, next);
  };

  const resetTablePrefs = () => {
    setColumns(null);
    setDensity('comfortable');
    persistPrefs(null, 'comfortable');
  };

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

  // Filters combine: an applied view, the search box and the quick-filter
  // rows all AND together. Clearing any of them is an explicit user action.
  const searchAst = useMemo(() => searchFilter(typeKey, debouncedSearch), [typeKey, debouncedSearch]);
  const manualAst = useMemo(() => filterAstFromRows(filterRows), [filterRows]);
  const appliedAst = useMemo(
    () =>
      typeKey === 'contact' && appliedView && isFilterAst(appliedView.filter_ast)
        ? appliedView.filter_ast
        : null,
    [typeKey, appliedView],
  );
  const activeFilter = useMemo(
    () => combineFilters(appliedAst, searchAst, manualAst),
    [appliedAst, searchAst, manualAst],
  );
  const objectsQuery = useObjects(typeKey, typeId, activeFilter, currentCursor);

  // The overlay subscription above re-renders when archives change, so this
  // filter always sees the current set.
  const rows = (objectsQuery.data?.rows ?? []).filter((row) => !isObjectArchived(row.id));

  const fields = FIELD_LABELS[typeKey];
  const visibleFields = useMemo(() => {
    const wanted = new Set(columns ?? defaultColumns(typeKey));
    wanted.add(fields[0]!.key);
    return fields.filter((field) => wanted.has(field.key));
  }, [typeKey, columns, fields]);
  const cellPadding = density === 'compact' ? '2px 8px' : undefined;
  const customized = columns !== null || density !== 'comfortable';

  const alreadySaved = Boolean(
    appliedView &&
      appliedAst &&
      JSON.stringify(activeFilter) === JSON.stringify(appliedView.filter_ast),
  );

  const applyView = (view: CrmView | null) => {
    setAppliedView(view);
    setSearch('');
    setFilterRows([]);
    setViewSaveError(null);
    if (view && Array.isArray(view.columns)) {
      const valid = view.columns.filter((key) => fields.some((field) => field.key === key));
      if (valid.length > 0) changeColumns(valid);
    }
  };

  const saveView = async (name: string) => {
    if (!activeFilter || typeKey !== 'contact' || savingView) return;
    setSavingView(true);
    setViewSaveError(null);
    try {
      const created = await createCrmView({
        type: 'contact',
        filter_ast: activeFilter,
        sort: [],
        columns: visibleFields.map((field) => field.key),
      });
      if (name.trim()) saveViewName(created.id, name);
      setAppliedView(created);
      setSearch('');
      setFilterRows([]);
      queryClient.setQueryData<CrmView[]>(['crm-views', 'contact'], (previous) =>
        previous && !previous.some((view) => view.id === created.id) ? [...previous, created] : previous ?? [created],
      );
      await queryClient.invalidateQueries({ queryKey: ['crm-views'] });
    } catch (cause) {
      setViewSaveError(errorMessage(screenError(cause)));
    } finally {
      setSavingView(false);
    }
  };

  const clearFilters = () => {
    setSearch('');
    setFilterRows([]);
    setAppliedView(null);
  };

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
      setSelection(clearSelection());
    }
  };

  // ------------------------------------------------------------ bulk select

  const pageIds = rows.map((row) => row.id);
  const selectedRows = rows.filter((row) => isSelected(selection, row.id));
  const selectedCount = selectionCount(selection);
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => isSelected(selection, id));
  const somePageSelected = pageIds.some((id) => isSelected(selection, id));

  const toggleSelection = (id: string, shiftKey: boolean) => {
    setSelection((current) =>
      shiftKey ? rangeSelect(current, pageIds, id) : toggleRow(current, id),
    );
  };

  const archiveTargetsFor = (records: ObjectRecord[]): ArchiveTarget[] =>
    records.map((record) => ({
      id: record.id,
      version: record.version,
      label: objectTitle(record, typeKey),
    }));

  const askArchive = (targets: ArchiveTarget[], nounOne: string, nounMany: string) => {
    if (targets.length === 0) return;
    setArchivePrompt({ targets, nounOne, nounMany });
  };

  const archiveBusyRef = useRef(false);

  const runArchive = async (targets: ArchiveTarget[]) => {
    if (archiveBusyRef.current || targets.length === 0) return;
    archiveBusyRef.current = true;
    setArchiveBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((target) => archiveObject(target.id, target.version)),
      );
      const archived: ArchiveTarget[] = [];
      const failed: ArchiveTarget[] = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') archived.push(targets[index]!);
        else failed.push(targets[index]!);
      });
      const archivedIds = new Set(archived.map((target) => target.id));
      if (selected && archivedIds.has(selected.id)) {
        setLinkedRecord(null);
        setSelectedId(null);
      }
      if (archived.length > 0) {
        const noun = archived.length === 1 ? 'contact' : 'contacts';
        const label =
          archived.length === 1 ? archived[0]!.label : `${archived.length} ${noun}`;
        toast.show({
          message: `Archived ${label}.`,
          durationMs: 10_000,
          undo: () => void undoArchive(archived.map((target) => target.id)),
        });
        setSelection((current) => ({
          ids: current.ids.filter((id) => !archivedIds.has(id)),
          anchor: current.anchor && archivedIds.has(current.anchor) ? null : current.anchor,
        }));
      }
      setArchiveRetry(failed.length > 0 ? failed : null);
      setArchivePrompt(null);
    } finally {
      archiveBusyRef.current = false;
      setArchiveBusy(false);
    }
  };

  const undoArchive = async (ids: string[]) => {
    const results = await Promise.allSettled(ids.map((id) => restoreObject(id)));
    const failed = results.filter((result) => result.status === 'rejected').length;
    if (failed > 0) {
      toast.show({
        message: `Could not restore ${failed === 1 ? 'one record' : `${failed} records`}. Try again.`,
        tone: 'error',
      });
    }
    await queryClient.invalidateQueries({ queryKey: ['objects'] });
  };

  const copySelectedEmails = async () => {
    const text = copyEmailsText(selectedRows);
    if (!text) {
      toast.show({ message: 'The selected contacts have no email addresses.' });
      return;
    }
    const count = text.split('\n').length;
    if (await copyText(text)) {
      toast.show({ message: `Copied ${count === 1 ? 'one email' : `${count} emails`}.` });
    } else {
      toast.show({ message: 'Could not copy. Select the emails and copy them by hand.', tone: 'error' });
    }
  };

  const exportSelectedCsv = () => {
    if (selectedRows.length === 0) return;
    const columns = ['id', ...visibleFields.map((field) => field.key)];
    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`contacts-${stamp}.csv`, rowsToCsv(selectedRows, columns));
    toast.show({ message: `Downloaded ${selectedRows.length === 1 ? 'one contact' : `${selectedRows.length} contacts`} as CSV.` });
  };

  const archivePromptCount = archivePrompt?.targets.length ?? 0;

  if (typesQuery.isPending) {
    return (
      <SkeletonRegion label="Loading your workspace">
        <div className="bc-card bc-stack">
          <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
          <div className="bc-skeleton" style={{ blockSize: '8rem' }} />
        </div>
      </SkeletonRegion>
    );
  }
  if (typesQuery.isError) {
    const info = screenError(typesQuery.error);
    return (
      <ErrorPanel
        title={info.code === 'FORBIDDEN' ? 'You do not have access to this workspace.' : 'We could not load your workspace.'}
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void typesQuery.refetch()}
      />
    );
  }

  const hasActiveFilter = Boolean(debouncedSearch || filterRows.length > 0 || appliedView);
  const noun = TYPE_NOUNS[typeKey];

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

        <FilterBar fields={fields} rows={filterRows} onChange={setFilterRows} />

        {typeKey === 'contact' ? (
          <ContactViewsBar
            activeViewId={appliedView?.id ?? null}
            canSave={Boolean(activeFilter) && !alreadySaved}
            alreadySaved={alreadySaved}
            saving={savingView}
            saveError={viewSaveError}
            onApplyView={applyView}
            onSaveView={(name) => void saveView(name)}
          />
        ) : null}

        {objectsQuery.isPending ? (
          <RecordsSkeleton cells={visibleFields.length + (typeKey === 'contact' ? 1 : 0)} />
        ) : objectsQuery.isError ? (
          <ErrorPanel
            title="We could not load records."
            message={errorMessage(screenError(objectsQuery.error))}
            details={errorDetails(screenError(objectsQuery.error))}
            onRetry={() => void objectsQuery.refetch()}
          />
        ) : rows.length === 0 ? (
          <div className="bc-card">
            {hasActiveFilter ? (
              <EmptyState
                title="Nothing matches these filters"
                description="Try a different search or remove a filter."
                action={
                  <button type="button" className="bc-button" onClick={clearFilters}>
                    Clear filters
                  </button>
                }
              />
            ) : (
              <EmptyState
                title={`No ${noun.many} yet`}
                description={`Import a file to add ${noun.many} to your workspace.`}
                action={
                  <Link className="bc-button" href="/">
                    Import a file
                  </Link>
                }
              />
            )}
          </div>
        ) : (
          <section className="bc-card" aria-label={`${typeKey} records`}>
            <TableControls
              fields={fields}
              visibleColumns={visibleFields.map((field) => field.key)}
              density={density}
              customized={customized}
              onColumnsChange={(next) => changeColumns(next)}
              onDensityChange={changeDensity}
              onReset={resetTablePrefs}
            />
            <table className="bc-data-table" aria-label={`${typeKey} records table`} style={{ marginBlockStart: 'var(--t-spacing-3)' }}>
              <caption className="bc-muted">
                Use arrow keys to move, Enter to open, Escape to close.
                {typeKey === 'contact' ? ' Space or x selects a row.' : ''}
              </caption>
              <thead>
                <tr>
                  {typeKey === 'contact' ? (
                    <th scope="col" style={{ padding: cellPadding }}>
                      <input
                        type="checkbox"
                        aria-label="Select all contacts on this page"
                        checked={allPageSelected}
                        ref={(element) => {
                          if (element) element.indeterminate = somePageSelected && !allPageSelected;
                        }}
                        onChange={(event) =>
                          setSelection(setPageSelection(selection, pageIds, event.target.checked))
                        }
                      />
                    </th>
                  ) : null}
                  {visibleFields.map((field) => (
                    <th key={field.key} scope="col" style={{ padding: cellPadding }}>
                      {field.label}
                      {typeKey === 'contact' && field.key === 'lifecycle_stage' ? (
                        <>
                          {' '}
                          <InfoTip label="lifecycle stage">{HELP_TEXT.lifecycleStage}</InfoTip>
                        </>
                      ) : null}
                      {typeKey === 'deal' && field.key === 'stage' ? (
                        <>
                          {' '}
                          <InfoTip label="stage">{HELP_TEXT.stage}</InfoTip>
                        </>
                      ) : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody ref={tableRef} onKeyDown={onTableKeyDown} tabIndex={0} aria-label="Records list">
                {rows.map((row) => {
                  const title = objectTitle(row, typeKey);
                  const checked = isSelected(selection, row.id);
                  return (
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
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          setSelectedId(row.id);
                        } else if (event.key === 'Escape') {
                          setSelectedId(null);
                        } else if (typeKey === 'contact' && (event.key === ' ' || event.key === 'x')) {
                          event.preventDefault();
                          toggleSelection(row.id, event.shiftKey);
                        }
                      }}
                    >
                      {typeKey === 'contact' ? (
                        <td style={{ padding: cellPadding }}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${title}`}
                            checked={checked}
                            onClick={(event) => event.stopPropagation()}
                            onChange={() => toggleSelection(row.id, false)}
                          />
                        </td>
                      ) : null}
                      {visibleFields.map((field) => (
                        <td key={field.key} style={{ padding: cellPadding }}>
                          {displayValue(row.data[field.key])}
                        </td>
                      ))}
                    </tr>
                  );
                })}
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

        {archiveRetry && archiveRetry.length > 0 ? (
          <ErrorPanel
            title="Some records could not be archived."
            message="The rest were archived. You can try the failed ones again."
            onRetry={() => {
              const retry = archiveRetry;
              setArchiveRetry(null);
              void runArchive(retry);
            }}
          />
        ) : null}
      </div>

      {typeKey === 'contact' ? (
        <BulkBar
          count={selectedCount}
          busy={archiveBusy}
          onCopyEmails={() => void copySelectedEmails()}
          onExportCsv={exportSelectedCsv}
          onArchive={() =>
            askArchive(
              archiveTargetsFor(selectedRows),
              'contact',
              'contacts',
            )
          }
          onClear={() => setSelection(clearSelection())}
        />
      ) : null}

      {selected ? (
        <DetailPanel
          record={selected}
          typeKey={selectedTypeKey}
          types={typesQuery.data ?? []}
          onClose={() => {
            setLinkedRecord(null);
            setSelectedId(null);
          }}
          onArchive={(target) =>
            askArchive([target], TYPE_NOUNS[selectedTypeKey].one, TYPE_NOUNS[selectedTypeKey].many)
          }
        />
      ) : null}

      <ConfirmDialog
        open={archivePrompt !== null}
        onCancel={() => {
          if (!archiveBusy) setArchivePrompt(null);
        }}
        onConfirm={() => {
          if (archivePrompt) void runArchive(archivePrompt.targets);
        }}
        title={archivePromptCount === 1 ? `Archive this ${archivePrompt?.nounOne ?? 'record'}?` : `Archive ${archivePromptCount} ${archivePrompt?.nounMany ?? 'records'}?`}
        consequence={
          archivePromptCount === 1
            ? `This archives ${archivePrompt?.targets[0]?.label ?? 'the record'}. You can restore it afterwards.`
            : `This archives ${archivePromptCount} ${archivePrompt?.nounMany ?? 'records'}. You can restore each one afterwards.`
        }
        confirmLabel={
          archivePromptCount === 1
            ? `Archive ${archivePrompt?.targets[0]?.label ?? 'record'}`
            : `Archive ${archivePromptCount} ${archivePrompt?.nounMany ?? 'records'}`
        }
        cancelLabel="Cancel"
        tone="danger"
        busy={archiveBusy}
      />
    </div>
  );
}
