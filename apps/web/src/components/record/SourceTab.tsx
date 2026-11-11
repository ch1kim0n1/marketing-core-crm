'use client';

import { CopyButton, EmptyState, ErrorPanel, Skeleton, SkeletonRegion } from '@bc/brand';
import Link from 'next/link';

import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';
import type { LineageField } from '../../lib/record/api.ts';
import { actorText, displayValueText, formatDateTime, humanizeField } from '../../lib/record/format.ts';
import { useObjectLineage } from '../../lib/record/queries.ts';
import styles from './record.module.css';

function LineageRow({ field, currentPrincipalId }: { field: LineageField; currentPrincipalId: string | null }) {
  return (
    <tr>
      <th scope="row">{humanizeField(field.field)}</th>
      <td>{field.source_column ?? '—'}</td>
      <td>{displayValueText(field.source_value)}</td>
      <td>{displayValueText(field.current_value)}</td>
      <td>
        {field.changed_since_import ? (
          <span className={styles.stack} style={{ gap: 'var(--t-spacing-1)' }}>
            <span className={styles.badge}>Changed since import</span>
            <span className={styles.meta}>
              {formatDateTime(field.last_changed_at)} · {actorText(field.last_changed_by, currentPrincipalId)}
            </span>
          </span>
        ) : (
          '—'
        )}
      </td>
    </tr>
  );
}

export function SourceTab({ objectId, currentPrincipalId }: { objectId: string; currentPrincipalId: string | null }) {
  const lineageQuery = useObjectLineage(objectId, true);

  let body;
  if (lineageQuery.isPending) {
    body = (
      <SkeletonRegion label="Loading source">
        <div className={styles.stack}>
          <Skeleton width="50%" height="1.25rem" />
          <Skeleton width="100%" height="4rem" />
          <Skeleton width="100%" height="6rem" />
        </div>
      </SkeletonRegion>
    );
  } else if (lineageQuery.isError) {
    const info = screenError(lineageQuery.error);
    body = (
      <ErrorPanel
        title="Source could not be loaded."
        message={errorMessage(info)}
        details={errorDetails(info)}
        onRetry={() => void lineageQuery.refetch()}
      />
    );
  } else {
    const lineage = lineageQuery.data;
    if (!lineage || lineage.source === null) {
      body = (
        <EmptyState
          title="Added by hand in Business Core."
          description="This record was not created by an import."
        />
      );
    } else {
      const source = lineage.source;
      body = (
        <div className={styles.stack}>
          <section className={styles.card} aria-label="Import source">
            <dl className="bc-detail-list">
              <div style={{ display: 'contents' }}>
                <dt>File name</dt>
                <dd>
                  <Link className="bc-button bc-button-secondary" href={`/imports/${encodeURIComponent(source.import_id)}`}>{source.filename}</Link>
                </dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Sheet or table</dt>
                <dd>{source.table_key}</dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Row number</dt>
                <dd>{source.row_number}</dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Mapping version</dt>
                <dd>{source.mapping_revision}</dd>
              </div>
              <div style={{ display: 'contents' }}>
                <dt>Import date</dt>
                <dd>{formatDateTime(source.imported_at)}</dd>
              </div>
            </dl>
            <div className={styles.stack} style={{ gap: 'var(--t-spacing-1)' }}>
              <span className={styles.sectionTitle}>File checksum</span>
              <div className="bc-row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <span className={styles.checksum}>{source.artifact_sha256}</span>
                <CopyButton value={source.artifact_sha256} label="Copy file checksum" display="text" />
              </div>
            </div>
          </section>
          {lineage.fields.length === 0 ? (
            <EmptyState title="No field sources recorded" description="This import did not record field-level sources." />
          ) : (
            <div className={styles.tableWrap}>
              <table className="bc-data-table" aria-label="Field sources">
                <caption>Where each value came from</caption>
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Column in file</th>
                    <th scope="col">Value in file</th>
                    <th scope="col">Value now</th>
                    <th scope="col">Changed</th>
                  </tr>
                </thead>
                <tbody>
                  {lineage.fields.map((field) => (
                    <LineageRow key={field.field} field={field} currentPrincipalId={currentPrincipalId} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      );
    }
  }

  return (
    <div className={styles.stack}>
      <h3 className={styles.sectionTitle}>Where did this come from?</h3>
      {body}
    </div>
  );
}
