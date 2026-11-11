'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { EvidenceList } from '@bc/ui';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from '../lib/api.ts';
import { detectedSourceNote } from '../lib/integrations/words.ts';
import { ImportErrorPanel } from './import/ImportErrorPanel.tsx';
import {
  draftToMappingIR,
  draftsFromProfile,
  extractApiError,
  TARGET_FIELDS,
  TRANSFORMS,
  unresolvedFields,
  unmappableColumns,
  type ApiErrorInfo,
  type FieldDraft,
  type ProfileResponse,
  type TableDraft,
} from '../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

const LAST_IR_KEY = 'bc-last-mapping-ir';

export function storeLastMappingIr(importId: string, ir: unknown): void {
  try {
    sessionStorage.setItem(`${LAST_IR_KEY}:${importId}`, JSON.stringify(ir));
  } catch {
    // Storage blocked; approval will ask the server instead.
  }
}

export function loadLastMappingIr(importId: string): unknown | null {
  try {
    const raw = sessionStorage.getItem(`${LAST_IR_KEY}:${importId}`);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function FieldRow({
  draft,
  targetType,
  evidence,
  onChange,
}: {
  draft: FieldDraft;
  targetType: string;
  evidence: string[];
  onChange: (next: FieldDraft) => void;
}) {
  const targets = TARGET_FIELDS[targetType] ?? TARGET_FIELDS.contact ?? [];
  const isArrayColumn = draft.skipped && draft.target === '' && evidence.some((item) => item.includes('array'));
  const status = isArrayColumn || draft.skipped ? 'skipped' : draft.target ? 'mapped' : 'unresolved';
  const statusLabel = isArrayColumn ? 'Cannot map' : status === 'skipped' ? 'Skipped' : status === 'mapped' ? 'Mapped' : 'Needs a target';
  return (
    <tr data-status={status}>
      <td data-label="Source column">
        <Text size="sm" weight="medium">
          {draft.source}
        </Text>
        <EvidenceList items={evidence} />
        {isArrayColumn ? (
          <Text size="xs" color="secondary">
            Array columns cannot be mapped to a single field.
          </Text>
        ) : null}
      </td>
      <td data-label="Target field">
        <span className="bc-row">
          <select
            className="bc-select"
            aria-label={`Target field for ${draft.source}`}
            value={draft.target}
            disabled={isArrayColumn}
            onChange={(event) => onChange({ ...draft, target: event.target.value, skipped: event.target.value === '' })}
          >
            <option value="">Do not import</option>
            {targets.map((field) => (
              <option key={field.key} value={field.key}>
                {field.label}
              </option>
            ))}
          </select>
          <select
            className="bc-select"
            aria-label={`Transform for ${draft.source}`}
            value={draft.transform}
            disabled={draft.skipped}
            onChange={(event) => onChange({ ...draft, transform: event.target.value as FieldDraft['transform'] })}
          >
            {TRANSFORMS.map((transform) => (
              <option key={transform.key} value={transform.key}>
                {transform.label}
              </option>
            ))}
          </select>
        </span>
      </td>
      <td data-label="Status">
        <Text size="sm" color="primary">
          {statusLabel}
        </Text>
      </td>
    </tr>
  );
}

export function MapStep({
  importId,
  profile,
  jobRevision,
  artifactId,
  onChanged,
}: {
  importId: string;
  profile: ProfileResponse;
  jobRevision: number;
  artifactId: string;
  onChanged?: () => void;
}) {
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<TableDraft[]>(() => draftsFromProfile(profile));
  const [activeTable, setActiveTable] = useState(0);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [failedAction, setFailedAction] = useState<'save' | 'check' | null>(null);
  const [busy, setBusy] = useState<'save' | 'check' | null>(null);
  const [savedCount, setSavedCount] = useState(0);

  const draft = drafts[activeTable];
  const table = profile.tables[activeTable];
  const evidenceByColumn = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const column of table?.columns ?? []) map.set(column.name, column.evidence);
    return map;
  }, [table]);

  const updateField = (tableIndex: number, source: string, next: FieldDraft) => {
    setDrafts((current) =>
      current.map((item, index) =>
        index === tableIndex
          ? { ...item, fields: item.fields.map((field) => (field.source === source ? next : field)) }
          : item,
      ),
    );
  };

  const postMapping = async (tableDraft: TableDraft, expectedRevision: number) => {
    const api = createApi();
    const mapping = draftToMappingIR(tableDraft, artifactId);
    const result = await api.POST('/v1/imports/{id}/mapping', {
      params: {
        path: { id: importId },
        header: await mutationHeaders(newIdempotencyKey()),
      },
      body: { mapping_ir: mapping, expected_revision: expectedRevision },
    });
    return result;
  };

  const saveMapping = async () => {
    setBusy('save');
    setError(null);
    let revision = jobRevision;
    let lastIr: unknown = null;
    for (const tableDraft of drafts) {
      const result = await postMapping(tableDraft, revision);
      if (result.error || !result.data) {
        setError(extractApiError(result.error));
        setFailedAction('save');
        setBusy(null);
        return;
      }
      lastIr = result.data.data.mapping_ir;
      storeLastMappingIr(importId, lastIr);
      revision += 1;
    }
    setSavedCount(drafts.length);
    setFailedAction(null);
    setBusy(null);
    await queryClient.invalidateQueries({ queryKey: ['import-status', importId] });
    onChanged?.();
  };

  const checkData = async () => {
    setBusy('check');
    setError(null);
    const api = createApi();
    const statusResult = await api.GET('/v1/imports/{id}', {
      params: { path: { id: importId }, header: await sessionHeaders() },
    });
    const revision = statusResult.data?.data.job_revision ?? jobRevision;
    const result = await api.POST('/v1/imports/{id}/validate', {
      params: {
        path: { id: importId },
        header: await mutationHeaders(newIdempotencyKey()),
      },
      body: { expected_revision: revision },
    });
    if (result.error || !result.data) {
      setError(extractApiError(result.error));
      setFailedAction('check');
      setBusy(null);
      return;
    }
    setFailedAction(null);
    setBusy(null);
    // One refetch only: the mock worker advances one step per status GET, so
    // an extra refetch would skip the validation screen entirely.
    await queryClient.invalidateQueries({ queryKey: ['import-status', importId] });
  };

  if (!draft || !table) {
    return (
      <div className="bc-card">
        <Text size="md" color="secondary">
          No tables to map.
        </Text>
      </div>
    );
  }

  const unresolved = unresolvedFields(draft);
  const unmappable = unmappableColumns(profile, draft.tableKey);
  const evidenceFor = (source: string) => evidenceByColumn.get(source) ?? [];

  return (
    <div className="bc-stack">
      {error ? (
        <ImportErrorPanel
          title={failedAction === 'check' ? 'The check did not run.' : 'The mapping did not save.'}
          error={error}
          onRetry={() => void (failedAction === 'check' ? checkData() : saveMapping())}
        />
      ) : null}

      {drafts.length > 1 ? (
        <div className="bc-row" role="tablist" aria-label="Tables">
          {drafts.map((item, index) => (
            <button
              key={item.tableKey}
              type="button"
              role="tab"
              aria-selected={index === activeTable}
              className={index === activeTable ? 'bc-button' : 'bc-button bc-button-secondary'}
              onClick={() => setActiveTable(index)}
            >
              {item.tableKey}
            </button>
          ))}
        </div>
      ) : null}

      <section className="bc-card bc-stack" aria-label={`Mapping for ${draft.tableKey}`}>
        {table.detected_source ? (
          <div className="bc-alert bc-alert-info" role="note">
            <Text size="sm">{detectedSourceNote(table.detected_source)}</Text>
          </div>
        ) : null}
        <div className="bc-row">
          <Text size="md" weight="semibold">
            {draft.tableKey} maps to {draft.targetType}
          </Text>
          {draft.keyFields.length > 0 ? (
            <Text size="sm" color="secondary">
              key: {draft.keyFields.join(', ')}
            </Text>
          ) : null}
        </div>
        {unresolved.length > 0 ? (
          <div className="bc-alert bc-alert-warning" role="status">
            <Text size="sm">
              {unresolved.length} column{unresolved.length === 1 ? '' : 's'} still need a target field:{' '}
              {unresolved.map((field) => field.source).join(', ')}
            </Text>
          </div>
        ) : null}
        {unmappable.length > 0 ? (
          <Text size="sm" color="secondary">
            Cannot map: {unmappable.join(', ')}
          </Text>
        ) : null}
        <table className="bc-mapping-table">
          <caption className="bc-muted">Source columns and target fields for {draft.tableKey}</caption>
          <thead>
            <tr>
              <th scope="col">Source column</th>
              <th scope="col">Target field</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {draft.fields.map((field) => (
              <FieldRow
                key={field.source}
                draft={field}
                targetType={draft.targetType}
                evidence={evidenceFor(field.source)}
                onChange={(next) => updateField(activeTable, field.source, next)}
              />
            ))}
          </tbody>
        </table>
        {draft.relationships.length > 0 ? (
          <div className="bc-stack">
            <Text size="sm" weight="medium">
              Links
            </Text>
            {draft.relationships.map((rel, index) => (
              <div key={`${rel.source_field}-${index}`} className="bc-row">
                <Text size="sm">
                  {rel.source_field} links to {rel.target_type} by {rel.lookup_field}
                </Text>
                <label className="bc-row" htmlFor={`on-missing-${draft.tableKey}-${index}`}>
                  <Text size="sm" color="secondary">
                    If the target is missing:
                  </Text>
                  <select
                    id={`on-missing-${draft.tableKey}-${index}`}
                    className="bc-select"
                    value={rel.on_missing}
                    onChange={(event) => {
                      const value = event.target.value as 'quarantine' | 'reject';
                      setDrafts((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === activeTable
                            ? {
                                ...item,
                                relationships: item.relationships.map((r, rIndex) =>
                                  rIndex === index ? { ...r, on_missing: value } : r,
                                ),
                              }
                            : item,
                        ),
                      );
                    }}
                  >
                    <option value="quarantine">Set the row aside</option>
                    <option value="reject">Reject the row</option>
                  </select>
                </label>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <div className="bc-row">
        <button type="button" className="bc-button" disabled={busy !== null} onClick={() => void saveMapping()}>
          {busy === 'save' ? 'Saving…' : 'Save mapping'}
        </button>
        <button type="button" className="bc-button bc-button-secondary" disabled={busy !== null} onClick={() => void checkData()}>
          {busy === 'check' ? 'Starting check…' : 'Check my data'}
        </button>
      </div>
      <Text size="sm" color="secondary">
        Save the mapping first, then check every row. You review the result before anything is imported.
      </Text>
      {savedCount > 0 ? (
        <Text size="sm" color="primary">
          Mapping saved. Now check every row.
        </Text>
      ) : null}
    </div>
  );
}
