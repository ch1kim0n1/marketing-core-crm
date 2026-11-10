'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { EvidenceList } from '@bc/ui';

import { createApi, idempotencyKey, workspaceHeaders } from '../lib/api.ts';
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
  type ValidationView,
} from '../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';
import type { components } from '@bc/contracts';

type Schema = components['schemas'];

export type MappingSave = {
  mappingHashes: string[];
  validation: ValidationView | null;
};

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
      <td>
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
      <td>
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
      <td>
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
  onSaved,
}: {
  importId: string;
  profile: ProfileResponse;
  onSaved?: () => void;
}) {
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<TableDraft[]>(() => draftsFromProfile(profile));
  const [activeTable, setActiveTable] = useState(0);
  const [encodingAck, setEncodingAck] = useState(false);
  const [save, setSave] = useState<MappingSave>({ mappingHashes: [], validation: null });
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const needsEncodingAck = (profile.warnings ?? []).includes('ENCODING_NOT_UTF8');
  const draft = drafts[activeTable];
  const table = profile.tables[activeTable];
  const evidenceByColumn = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const column of table?.columns ?? []) map.set(column.name, column.evidence);
    return map;
  }, [table]);

  const statusQuery = useQuery({
    queryKey: ['import-status', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}', {
        params: { path: { id: importId }, header: workspaceHeaders() },
      });
      if (result.error || !result.data) return null;
      return result.data.data;
    },
    retry: false,
  });

  const validationQuery = useQuery({
    queryKey: ['import-validation', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/validation', {
        params: { path: { id: importId }, header: workspaceHeaders() },
      });
      if (result.error || !result.data) return null;
      return result.data.data as ValidationView;
    },
    retry: false,
  });

  const shownValidation = save.validation ?? validationQuery.data ?? null;

  const updateField = (tableIndex: number, source: string, next: FieldDraft) => {
    setDrafts((current) =>
      current.map((item, index) =>
        index === tableIndex
          ? { ...item, fields: item.fields.map((field) => (field.source === source ? next : field)) }
          : item,
      ),
    );
  };

  const saveAndValidate = async () => {
    setBusy(true);
    setError(null);
    const api = createApi();
    const status = statusQuery.data;
    let expectedRevision = status?.counts?.mapping_revisions ?? 0;
    const hashes: string[] = [];
    for (const tableDraft of drafts) {
      const mapping = draftToMappingIR(tableDraft, importId);
      const body: Schema['MappingRevisionCreate'] & { encoding_ack?: string } = {
        mapping_ir: mapping,
        expected_revision: expectedRevision,
        ...(needsEncodingAck && encodingAck ? { encoding_ack: 'windows-1252' } : {}),
      };
      const result = await api.POST('/v1/imports/{id}/mapping', {
        params: {
          path: { id: importId },
          header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
        },
        body,
      });
      if (result.error || !result.data) {
        setError(extractApiError(result.error));
        setBusy(false);
        return;
      }
      hashes.push(result.data.data.mapping_hash);
      expectedRevision += 1;
    }
    const validation = await api.POST('/v1/imports/{id}/validate', {
      params: {
        path: { id: importId },
        header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
      },
      body: { expected_revision: expectedRevision },
    });
    if (validation.error || !validation.data) {
      setError(extractApiError(validation.error));
      setBusy(false);
      return;
    }
    const validationResult = await api.GET('/v1/imports/{id}/validation', {
      params: { path: { id: importId }, header: workspaceHeaders() },
    });
    setSave({
      mappingHashes: hashes,
      validation: (validationResult.data?.data as ValidationView | undefined) ?? null,
    });
    setBusy(false);
    await queryClient.invalidateQueries({ queryKey: ['import-status', importId] });
    await queryClient.invalidateQueries({ queryKey: ['import-validation', importId] });
    onSaved?.();
  };

  const approve = useMutation({
    mutationFn: async () => {
      const api = createApi();
      const mappingHash = save.mappingHashes.at(-1);
      if (!mappingHash || !shownValidation) throw new Error('Save the mapping and validate first.');
      const result = await api.POST('/v1/imports/{id}/approve', {
        params: {
          path: { id: importId },
          header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
        },
        body: { mapping_hash: mappingHash, validation_hash: shownValidation.validation_hash },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return result.data.data;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['import-status', importId] });
    },
  });

  const execute = useMutation({
    mutationFn: async (approvalToken: string) => {
      const api = createApi();
      const result = await api.POST('/v1/imports/{id}/execute', {
        params: {
          path: { id: importId },
          header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
        },
        body: { approval_token: approvalToken },
      });
      if (result.error || !result.data) throw extractApiError(result.error);
      return result.data.data;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      onSaved?.();
    },
  });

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
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{error.message}</Text>
        </div>
      ) : null}
      {approve.error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{extractApiError(approve.error).message}</Text>
        </div>
      ) : null}
      {execute.error ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">{extractApiError(execute.error).message}</Text>
        </div>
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

      {needsEncodingAck ? (
        <label className="bc-row">
          <input
            type="checkbox"
            checked={encodingAck}
            onChange={(event) => setEncodingAck(event.target.checked)}
          />
          <Text size="sm">
            I understand this file is not UTF-8 encoded and the text may contain characters that need care.
          </Text>
        </label>
      ) : null}

      <div className="bc-row">
        <button
          type="button"
          className="bc-button"
          disabled={busy || (needsEncodingAck && !encodingAck)}
          onClick={() => void saveAndValidate()}
        >
          {busy ? 'Saving…' : 'Save mapping and check'}
        </button>
      </div>

      {shownValidation ? <ValidationPanel validation={shownValidation} /> : null}

      {shownValidation && shownValidation.status !== 'FAILED' ? (
        <ReviewActions
          canApprove={save.mappingHashes.length > 0}
          approving={approve.isPending}
          executing={execute.isPending}
          onApprove={() => approve.mutate()}
          onExecute={(token) => execute.mutate(token)}
          approval={approve.data ?? null}
        />
      ) : null}
    </div>
  );
}

function ValidationPanel({ validation }: { validation: ValidationView }) {
  const statusClass =
    validation.status === 'VALID' ? 'bc-alert-info' : validation.status === 'WARNINGS' ? 'bc-alert-warning' : 'bc-alert-error';
  return (
    <section className={`bc-alert ${statusClass}`} aria-label="Validation result">
      <Text size="md" weight="semibold">
        Check result: {validation.status}
      </Text>
      <Text size="sm">
        {validation.parsed} rows read, {validation.valid} ready, {validation.quarantined} set aside,{' '}
        {validation.unresolved_relations} links unresolved.
      </Text>
      {validation.warnings.length > 0 ? <Text size="sm">Warnings: {validation.warnings.join(', ')}</Text> : null}
      {validation.errors.length > 0 ? (
        <Text size="sm">Errors: {validation.errors.length} found. Review the mapping and try again.</Text>
      ) : null}
    </section>
  );
}

function ReviewActions({
  canApprove,
  approving,
  executing,
  onApprove,
  onExecute,
  approval,
}: {
  canApprove: boolean;
  approving: boolean;
  executing: boolean;
  onApprove: () => void;
  onExecute: (token: string) => void;
  approval: { approval_token: string } | null;
}) {
  return (
    <div className="bc-row">
      <button type="button" className="bc-button" disabled={!canApprove || approving} onClick={onApprove}>
        {approving ? 'Approving…' : 'Approve import'}
      </button>
      {approval ? (
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={executing}
          onClick={() => onExecute(approval.approval_token)}
        >
          {executing ? 'Importing…' : 'Run import'}
        </button>
      ) : null}
      {!canApprove ? (
        <Text size="sm" color="secondary">
          Save the mapping in this session to enable approval.
        </Text>
      ) : null}
    </div>
  );
}
