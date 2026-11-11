'use client';

import { SkeletonRegion, SkeletonText, ShortId } from '@bc/brand';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from '../lib/api.ts';
import { duplicateHeadline, duplicateNotice } from '../lib/import/duplicates.ts';
import { ImportUndo } from './import/UndoImport.tsx';
import { ImportErrorPanel } from './import/ImportErrorPanel.tsx';
import { loadLastMappingIr } from './MapStep.tsx';
import {
  extractApiError,
  mappingHash,
  shortHash,
  stateLabel,
  type ApiErrorInfo,
  type ImportStatusWithMapping,
  type ProfileResponse,
  type RejectedRowView,
  type RowErrorView,
  type ValidationView,
} from '../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

type SchemaMappingIR = import('@bc/contracts').components['schemas']['MappingIR'];

async function fetchValidation(importId: string): Promise<ValidationView | null> {
  const api = createApi();
  const result = await api.GET('/v1/imports/{id}/validation', {
    params: { path: { id: importId }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) return null;
  return result.data.data as ValidationView;
}

async function postValidate(importId: string, expectedRevision: number, acknowledge: string[]) {
  const api = createApi();
  return api.POST('/v1/imports/{id}/validate', {
    params: { path: { id: importId }, header: await mutationHeaders(newIdempotencyKey()) },
    body: {
      expected_revision: expectedRevision,
      ...(acknowledge.length > 0 ? { acknowledge_warnings: acknowledge as ('ENCODING_NOT_UTF8')[] } : {}),
    },
  });
}

function useValidationQuery(importId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['import-validation', importId],
    queryFn: () => fetchValidation(importId),
    enabled,
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      return data ? false : 2000;
    },
  });
}

// ------------------------------------------------------------- validate step

export function ValidateStep({
  importId,
  jobRevision,
  profile,
  onChanged,
}: {
  importId: string;
  jobRevision: number;
  profile: ProfileResponse | null;
  onChanged?: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [ack, setAck] = useState(false);
  const validationQuery = useValidationQuery(importId, true);
  const validation = validationQuery.data ?? null;

  const needsEncodingAck = (profile?.warnings ?? []).includes('ENCODING_NOT_UTF8');
  const encodingFailed = validation?.status === 'FAILED' && validation.errors.some((item) => item.error_code === 'ENCODING_NOT_UTF8');
  const isLoading = validationQuery.isLoading;
  const isError = validationQuery.isError;

  const recheck = async () => {
    setBusy(true);
    setError(null);
    const result = await postValidate(importId, jobRevision, ack ? ['ENCODING_NOT_UTF8'] : []);
    if (result.error || !result.data) {
      setError(extractApiError(result.error));
      setBusy(false);
      return;
    }
    setBusy(false);
    await queryClient.invalidateQueries({ queryKey: ['import-status', importId] });
    await queryClient.invalidateQueries({ queryKey: ['import-validation', importId] });
    onChanged?.();
  };

  if (isLoading) {
    return (
      <section className="bc-card" aria-label="Check result loading">
        <SkeletonRegion label="Checking your data">
          <div className="bc-stack">
            <SkeletonText lines={2} />
            <SkeletonText lines={3} />
          </div>
        </SkeletonRegion>
      </section>
    );
  }
  if (isError) {
    return (
      <section className="bc-card">
        <ImportErrorPanel
          title="We could not load the check result."
          error={extractApiError(validationQuery.error)}
          onRetry={() => void validationQuery.refetch()}
        />
      </section>
    );
  }
  if (!validation) {
    return (
      <div className="bc-card" role="status">
        <Text size="md">The check is still running. This page updates by itself.</Text>
      </div>
    );
  }

  return (
    <div className="bc-stack">
      {error ? <ImportErrorPanel title="The check did not run" error={error} onRetry={() => void recheck()} /> : null}
      <section
        className={`bc-alert ${validation.status === 'VALID' ? 'bc-alert-info' : validation.status === 'WARNINGS' ? 'bc-alert-warning' : 'bc-alert-error'}`}
        aria-label="Check result"
      >
        <Text size="md" weight="semibold">
          {validation.status === 'VALID' ? 'All rows look good' : validation.status === 'WARNINGS' ? 'A few things to review' : 'Some rows need attention'}
        </Text>
        <Text size="sm">
          {validation.parsed} rows read, {validation.valid} ready, {validation.quarantined} set aside, {validation.skipped} skipped,{' '}
          {validation.unresolved_relations} links unresolved.
        </Text>
      </section>

      {Object.keys(validation.warning_counts ?? {}).length > 0 ? (
        <section className="bc-card bc-stack" aria-label="Warnings">
          <Text size="md" weight="semibold">
            Warnings
          </Text>
          {Object.entries(validation.warning_counts ?? {}).map(([code, count]) => (
            <Text key={code} size="sm">
              {warningLabel(code)}: {count}
            </Text>
          ))}
        </section>
      ) : null}

      {validation.unmapped_columns && validation.unmapped_columns.length > 0 ? (
        <section className="bc-card bc-stack" aria-label="Columns not imported">
          <Text size="md" weight="semibold">
            Columns not imported
          </Text>
          <Text size="sm">{validation.unmapped_columns.join(', ')}</Text>
        </section>
      ) : null}

      {validation.errors.length > 0 ? (
        <section className="bc-card bc-stack" aria-label="Row problems">
          <Text size="md" weight="semibold">
            First {Math.min(20, validation.errors.length)} problems
          </Text>
          <div className="bc-table-scroll">
          <table className="bc-data-table">
            <thead>
              <tr>
                <th scope="col">Row</th>
                <th scope="col">Problem</th>
                <th scope="col">What to do</th>
              </tr>
            </thead>
            <tbody>
              {(validation.errors as unknown as RowErrorView[]).slice(0, 20).map((item, index) => (
                <tr key={`${item.table_key}-${item.row_number}-${index}`}>
                  <td>{item.table_key ? `${item.table_key} row ${item.row_number}` : 'File'}</td>
                  <td>{errorLabel(item.error_code ?? 'UNKNOWN')}</td>
                  <td>{item.remediation ?? 'Check the source file and try again.'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {(validation.errors as unknown as RowErrorView[]).length > 20 ? (
            <Text size="sm" color="secondary">
              {(validation.errors as unknown as RowErrorView[]).length - 20} more problems are not shown here.
            </Text>
          ) : null}
        </section>
      ) : null}

      {encodingFailed || (needsEncodingAck && validation.status === 'FAILED') ? (
        <section className="bc-card bc-stack" aria-label="Encoding confirmation">
          <Text size="md" weight="semibold">
            This file is not UTF-8 encoded
          </Text>
          <Text size="sm">
            Some characters may look different after import. Confirm you want to continue with this file.
          </Text>
          <label className="bc-row">
            <input type="checkbox" checked={ack} onChange={(event) => setAck(event.target.checked)} />
            <Text size="sm">I understand and want to check this file anyway.</Text>
          </label>
          <div className="bc-row">
            <button
              type="button"
              className="bc-button"
              disabled={!ack || busy}
              onClick={() => void recheck()}
            >
              {busy ? 'Checking…' : 'Check again'}
            </button>
          </div>
        </section>
      ) : null}

      {validation.status === 'FAILED' && !encodingFailed ? (
        <Text size="sm" color="secondary">
          Fix the problems above, then adjust the mapping and check again.
        </Text>
      ) : null}
    </div>
  );
}

function warningLabel(code: string): string {
  switch (code) {
    case 'ENCODING_NOT_UTF8':
      return 'File is not UTF-8';
    case 'ARRAY_NOT_SCALAR':
      return 'List values kept as text';
    case 'FORMULA_LIKE_VALUE':
      return 'Cells that look like formulas, kept as text';
    case 'MISSING_RELATION_TARGET':
      return 'Rows whose linked record was not found';
    default:
      return code;
  }
}

function errorLabel(code: string): string {
  switch (code) {
    case 'DUPLICATE_KEY':
      return 'Duplicate value';
    case 'REQUIRED_FIELD_MISSING':
      return 'Missing required value';
    case 'INVALID_EMAIL':
      return 'Email looks wrong';
    case 'INVALID_TYPE':
      return 'Value has the wrong type';
    case 'ENCODING_NOT_UTF8':
      return 'File encoding problem';
    default:
      return code;
  }
}

// --------------------------------------------------------------- approve step

export function ApproveStep({
  importId,
  status,
  onChanged,
  onChangeMatchKey,
}: {
  importId: string;
  status: ImportStatusWithMapping;
  onChanged?: () => void;
  onChangeMatchKey?: () => void;
}) {
  const queryClient = useQueryClient();
  const validationQuery = useValidationQuery(importId, true);
  const validation = validationQuery.data ?? null;
  const [mappingHashValue, setMappingHashValue] = useState<string | null>(null);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [dupeAck, setDupeAck] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<ApiErrorInfo | null>(null);

  useEffect(() => {
    const stored = loadLastMappingIr(importId) as SchemaMappingIR | null;
    void (async () => {
      if (stored) {
        setMappingHashValue(await mappingHash(stored));
      } else if (status.current_mapping?.mapping_hash) {
        setMappingHashValue(status.current_mapping.mapping_hash);
      }
    })();
  }, [importId, status.current_mapping?.mapping_hash]);

  const failed = validation?.status === 'FAILED';
  const duplicates = duplicateNotice(validation, status.prior_import_id, status.warnings ?? []);
  const hasDuplicates = duplicates.duplicateRows > 0 || duplicates.priorImport;
  const canApprove = Boolean(validation && !failed && mappingHashValue && validation.validation_hash && (!hasDuplicates || dupeAck));

  const cancelImport = async () => {
    setCancelling(true);
    setCancelError(null);
    const api = createApi();
    const result = await api.POST('/v1/imports/{id}/cancel', {
      params: { path: { id: importId }, header: await mutationHeaders(newIdempotencyKey()) },
      body: { expected_revision: status.job_revision },
    });
    setCancelling(false);
    if (result.error || !result.data) {
      setCancelError(extractApiError(result.error));
      return;
    }
    await queryClient.invalidateQueries();
    onChanged?.();
  };

  const approveAndRun = async () => {
    if (!validation || !mappingHashValue) return;
    setBusy(true);
    setError(null);
    const api = createApi();
    const approved = await api.POST('/v1/imports/{id}/approve', {
      params: { path: { id: importId }, header: await mutationHeaders(newIdempotencyKey()) },
      body: { mapping_hash: mappingHashValue, validation_hash: validation.validation_hash },
    });
    if (approved.error || !approved.data) {
      setError(extractApiError(approved.error));
      setBusy(false);
      return;
    }
    const token = approved.data.data.approval_token;
    const executed = await api.POST('/v1/imports/{id}/execute', {
      params: { path: { id: importId }, header: await mutationHeaders(newIdempotencyKey()) },
      body: { approval_token: token },
    });
    setBusy(false);
    if (executed.error || !executed.data) {
      setError(extractApiError(executed.error));
      return;
    }
    await queryClient.invalidateQueries();
    onChanged?.();
  };

  if (validationQuery.isLoading) {
    return (
      <section className="bc-card" aria-label="Approval summary loading">
        <SkeletonRegion label="Loading the check result">
          <div className="bc-stack">
            <SkeletonText lines={2} />
            <SkeletonText lines={3} />
          </div>
        </SkeletonRegion>
      </section>
    );
  }
  if (validationQuery.isError || !validation) {
    return (
      <section className="bc-card">
        <ImportErrorPanel
          title="We could not load the check result."
          error={extractApiError(validationQuery.error)}
          onRetry={() => void validationQuery.refetch()}
        />
      </section>
    );
  }

  const duplicateRows = duplicateNotice(validation, status.prior_import_id, status.warnings ?? []);
  return (
    <div className="bc-stack">
      {hasDuplicates ? (
        <section className="bc-alert bc-alert-warning" role="alert" aria-label="Possible duplicates">
          <Text size="md" weight="semibold">
            {duplicateHeadline(duplicateRows)}
          </Text>
          {duplicateRows.examples.length > 0 ? (
            <div className="bc-table-scroll">
            <table className="bc-data-table">
              <caption className="bc-muted">Rows that look like records you already have</caption>
              <thead>
                <tr>
                  <th scope="col">Table</th>
                  <th scope="col">Row</th>
                  <th scope="col">Field</th>
                </tr>
              </thead>
              <tbody>
                {duplicateRows.examples.map((example, index) => (
                  <tr key={index}>
                    <td>{example.tableKey}</td>
                    <td>{example.rowNumber}</td>
                    <td>{example.field}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          ) : null}
          <Text size="sm">
            The default is to continue and skip the duplicate rows. You can also go back and change the match key, or cancel this
            import.
          </Text>
          <div className="bc-row">
            {onChangeMatchKey ? (
              <button type="button" className="bc-button" onClick={onChangeMatchKey}>
                Go back and change the match key
              </button>
            ) : null}
            <button type="button" className="bc-button" disabled={cancelling} onClick={() => void cancelImport()}>
              {cancelling ? 'Cancelling…' : 'Cancel this import'}
            </button>
          </div>
          {cancelError ? (
            <ImportErrorPanel
              title="The import was not cancelled."
              error={cancelError}
              onRetry={() => void cancelImport()}
            />
          ) : null}
          <label className="bc-row">
            <input type="checkbox" checked={dupeAck} onChange={(event) => setDupeAck(event.target.checked)} />
            <Text size="sm">I have read this</Text>
          </label>
        </section>
      ) : null}
      {error ? (
        <ImportErrorPanel title="The import did not start." error={error} onRetry={() => void approveAndRun()} />
      ) : null}
      <section className="bc-card bc-stack" aria-label="Approval summary">
        <Text size="md" weight="semibold">
          Ready to import {status.counts?.parsed ?? 0} rows
        </Text>
        <Text size="sm">
          Mapping {mappingHashValue ? shortHash(mappingHashValue) : 'not saved in this browser'} · Check{' '}
          {shortHash(validation.validation_hash)}
        </Text>
        {failed ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">The check failed. Go back, fix the problems and check again before approving.</Text>
          </div>
        ) : null}
        <div className="bc-row">
          <button
            type="button"
            className="bc-button"
            disabled={!canApprove || busy}
            onClick={() => void approveAndRun()}
          >
            {busy ? 'Approving…' : 'Approve and import'}
          </button>
        </div>
        {!canApprove && !failed ? (
          <Text size="sm" color="secondary">
            {hasDuplicates ? 'Approve unlocks once you tick "I have read this" above.' : 'Approval is available once the check result loads.'}
          </Text>
        ) : null}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- progress step

export function ProgressStep({ status }: { status: ImportStatusWithMapping }) {
  const percent = Math.round((status.stage_progress ?? 0) * 100);
  return (
    <section className="bc-card bc-stack" aria-label="Import progress">
      <Text size="lg" weight="semibold">
        {stateLabel(status.state)}
      </Text>
      <div
        className="bc-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label="Import progress"
      >
        <div className="bc-progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <Text size="sm" color="secondary">
        {percent}% done. This page updates by itself.
      </Text>
      <Text size="sm" color="secondary">
        File: {status.filename}
      </Text>
    </section>
  );
}

// ------------------------------------------------------------- reconcile step

export function RejectedRows({ importId }: { importId: string }) {
  const rowsQuery = useInfiniteQuery({
    queryKey: ['import-rejected-rows', importId],
    queryFn: async ({ pageParam }) => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/rejected-rows', {
        params: {
          path: { id: importId },
          query: pageParam ? { cursor: pageParam } : {},
          header: await sessionHeaders(),
        },
      });
      if (result.error || !result.data) throw result.error ?? new Error('Failed to load rejected rows.');
      return {
        rows: result.data.data as RejectedRowView[],
        nextCursor: result.data.meta?.next_cursor ?? null,
      };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    retry: false,
  });

  if (rowsQuery.isLoading) {
    return (
      <SkeletonRegion label="Loading set-aside rows">
        <div className="bc-stack">
          <SkeletonText lines={2} />
          <SkeletonText lines={2} />
        </div>
      </SkeletonRegion>
    );
  }
  if (rowsQuery.isError) {
    return (
      <ImportErrorPanel
        title="We could not load the set-aside rows."
        error={extractApiError(rowsQuery.error)}
        onRetry={() => void rowsQuery.refetch()}
      />
    );
  }
  const rows = rowsQuery.data?.pages.flatMap((page) => page.rows) ?? [];
  if (rows.length === 0) {
    return (
      <Text size="sm" color="secondary">
        No rows were set aside.
      </Text>
    );
  }
  return (
    <div className="bc-stack">
      <div className="bc-table-scroll">
      <table className="bc-data-table">
        <caption className="bc-muted">Rows that were not imported</caption>
        <thead>
          <tr>
            <th scope="col">Table</th>
            <th scope="col">Row</th>
            <th scope="col">Problem</th>
            <th scope="col">What to do</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${row.table_key}-${row.row_number}-${index}`}>
              <td>{row.table_key}</td>
              <td>{row.row_number}</td>
              <td>{row.error_code}</td>
              <td>{row.remediation}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {rowsQuery.hasNextPage ? (
        <button
          type="button"
          className="bc-button bc-button-secondary"
          disabled={rowsQuery.isFetchingNextPage}
          onClick={() => void rowsQuery.fetchNextPage()}
        >
          {rowsQuery.isFetchingNextPage ? 'Loading…' : 'Show more rows'}
        </button>
      ) : null}
    </div>
  );
}

export function ReconcileStep({
  importId,
  status,
  fileHash,
}: {
  importId: string;
  status: ImportStatusWithMapping;
  fileHash?: string;
}) {
  const reconciliationQuery = useQuery({
    queryKey: ['import-reconciliation', importId],
    queryFn: async () => {
      const api = createApi();
      const result = await api.GET('/v1/imports/{id}/reconciliation', {
        params: { path: { id: importId }, header: await sessionHeaders() },
      });
      if (result.error || !result.data) throw result.error ?? new Error('Failed to load reconciliation.');
      return result.data.data;
    },
    retry: false,
  });

  const counts = status.counts;
  const recon = reconciliationQuery.data;
  const importedCount = counts?.imported ?? recon?.imported ?? 0;

  return (
    <div className="bc-stack">
      <section className="bc-card bc-stack" aria-label="Import summary">
        <Text size="lg" weight="semibold">
          {status.state === 'NEEDS_REVIEW' ? 'Import finished with items to review' : 'Import complete'}
        </Text>
        <Text size="sm">
          {counts?.parsed ?? recon?.parsed ?? 0} rows read · {counts?.imported ?? recon?.imported ?? 0} imported ·{' '}
          {counts?.quarantined ?? recon?.quarantined ?? 0} set aside ·{' '}
          {counts?.explicitly_skipped ?? recon?.explicitly_skipped ?? 0} skipped ·{' '}
          {counts?.relations_created ?? recon?.relations_created ?? 0} links created ·{' '}
          {counts?.unresolved_relations ?? recon?.unresolved_relations ?? 0} links unresolved
        </Text>
        <Text size="sm" color="secondary">
          Import <ShortId value={importId} />
          {fileHash ? (
            <>
              {' '}
              · File hash <ShortId value={fileHash} />
            </>
          ) : null}
        </Text>
        {reconciliationQuery.isLoading ? (
          <SkeletonRegion label="Loading the full summary">
            <SkeletonText lines={2} />
          </SkeletonRegion>
        ) : reconciliationQuery.isError ? (
          <ImportErrorPanel
            title="We could not load the full summary."
            error={extractApiError(reconciliationQuery.error)}
            onRetry={() => void reconciliationQuery.refetch()}
          />
        ) : null}
        {status.state === 'COMPLETE' ? (
          <ImportUndo importId={importId} importedCount={importedCount} />
        ) : null}
        <div className="bc-row">
          <Link href="/workspace" className="bc-button">
            Open your workspace
          </Link>
          <Link href="/" className="bc-button bc-button-secondary">
            Start another import
          </Link>
        </div>
      </section>

      <section className="bc-card bc-stack" aria-label="Set aside rows">
        <Text size="md" weight="semibold">
          Rows that were not imported
        </Text>
        {(counts?.quarantined ?? 0) > 0 || (recon?.quarantined ?? 0) > 0 ? (
          <RejectedRows importId={importId} />
        ) : (
          <Text size="sm" color="secondary">
            Every row was imported or skipped on purpose.
          </Text>
        )}
      </section>
    </div>
  );
}
