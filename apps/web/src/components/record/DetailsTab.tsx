'use client';

import { EmptyState, ErrorPanel, ShortId, Skeleton, SkeletonRegion } from '@bc/brand';
import { useEffect, useMemo, useState } from 'react';

import type { ObjectRecord } from '../../lib/crm.ts';
import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';
import { patchObject, type RecordPatchError } from '../../lib/record/api.ts';
import {
  buildCustomFieldPatch,
  initialCustomFieldValues,
  type CustomFieldValues,
  type FieldIssue,
} from '../../lib/record/fields.ts';
import { displayValueText } from '../../lib/record/format.ts';
import { useCustomFields } from '../../lib/record/queries.ts';
import { isCustomFieldType, type CustomField } from '../../lib/record/types.ts';
import type { RecordField } from './RecordPanel.tsx';
import styles from './record.module.css';

type Conflict = { current?: ObjectRecord; patch: Record<string, unknown> };
const NO_FIELDS: CustomField[] = [];

function issueFor(issues: readonly FieldIssue[], property: string): string | undefined {
  return issues.find((issue) => issue.property === property)?.reason;
}

function CustomFieldInput({
  field,
  value,
  current,
  issue,
  onChange,
}: {
  field: CustomField;
  value: string | boolean;
  current: unknown;
  issue?: string;
  onChange: (value: string | boolean) => void;
}) {
  const invalid = issue !== undefined;
  if (field.kind === 'boolean') {
    return (
      <div className={styles.field}>
        <label className={styles.checkRow}>
          <input
            type="checkbox"
            checked={value === true}
            aria-invalid={invalid || undefined}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span className={styles.fieldLabel}>{field.label}</span>
        </label>
        {issue ? <p className={styles.fieldError}>{issue}</p> : null}
      </div>
    );
  }

  const inputValue = typeof value === 'string' ? value : '';
  const control =
    field.kind === 'select' ? (
      <select
        className="bc-input"
        value={inputValue}
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
      >
        {!currentHasText(current) ? <option value="">Not set</option> : null}
        {(field.options ?? []).map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
        {inputValue && !(field.options ?? []).includes(inputValue) ? (
          <option value={inputValue}>{inputValue}</option>
        ) : null}
      </select>
    ) : (
      <input
        className="bc-input"
        type={field.kind === 'number' ? 'number' : field.kind === 'date' ? 'date' : 'text'}
        value={inputValue}
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    );

  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{field.label}</span>
      {control}
      {issue ? <p className={styles.fieldError}>{issue}</p> : null}
    </label>
  );
}

function currentHasText(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

export function DetailsTab({
  record,
  typeKey,
  fields,
  onRecordUpdated,
  onRefreshRecord,
}: {
  record: ObjectRecord;
  typeKey: string;
  fields: readonly RecordField[];
  onRecordUpdated: (record: ObjectRecord) => void;
  onRefreshRecord: () => void | Promise<void>;
}) {
  const customType = isCustomFieldType(typeKey) ? typeKey : null;
  const customFieldsQuery = useCustomFields(typeKey, customType !== null);
  const allCustomFields = customFieldsQuery.data ?? NO_FIELDS;
  // M11a: archived fields keep their stored values but leave the edit form.
  const editableFields = useMemo(() => allCustomFields.filter((field) => !field.archived), [allCustomFields]);
  const archivedFields = useMemo(() => allCustomFields.filter((field) => field.archived), [allCustomFields]);
  const [values, setValues] = useState<CustomFieldValues>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);

  useEffect(() => {
    setValues(initialCustomFieldValues(editableFields, record.data));
    setSaveError(null);
    setConflict(null);
  }, [editableFields, record.data, record.id, record.version]);

  const { patch, issues, changed } = useMemo(
    () => buildCustomFieldPatch(editableFields, record.data, values),
    [editableFields, record.data, values],
  );

  const save = async (patchOverride = patch, versionOverride = record.version) => {
    if (saving || !changed) return;
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await patchObject(record.id, versionOverride, patchOverride);
      setConflict(null);
      onRecordUpdated(updated);
    } catch (cause) {
      const info = cause as RecordPatchError;
      if (info.code === 'VERSION_CONFLICT' || info.status === 409) {
        setConflict({ current: info.current, patch: patchOverride });
      } else {
        setSaveError(errorMessage(screenError(cause)));
      }
    } finally {
      setSaving(false);
    }
  };

  const refreshConflict = async () => {
    if (!conflict) return;
    if (conflict.current) {
      onRecordUpdated(conflict.current);
    } else {
      await onRefreshRecord();
    }
    setConflict(null);
  };

  return (
    <div className={styles.stack}>
      <dl className="bc-detail-list">
        <div style={{ display: 'contents' }}>
          <dt>Record ID</dt>
          <dd>
            <ShortId value={record.id} />
          </dd>
        </div>
        {fields.map((field) => (
          <div key={field.key} style={{ display: 'contents' }}>
            <dt>{field.label}</dt>
            <dd>{displayValueText(record.data[field.key])}</dd>
          </div>
        ))}
      </dl>

      <section className={styles.stack} aria-label="Custom fields">
        <h3 className={styles.sectionTitle}>Custom fields</h3>
        {customType === null ? (
          <p className={styles.meta}>Custom fields are available for contacts, companies, deals, leads and campaigns.</p>
        ) : customFieldsQuery.isPending ? (
          <SkeletonRegion label="Loading custom fields">
            <div className={styles.customGrid}>
              <Skeleton width="100%" height="2.5rem" />
              <Skeleton width="100%" height="2.5rem" />
            </div>
          </SkeletonRegion>
        ) : customFieldsQuery.isError ? (
          <ErrorPanel
            title="Custom fields could not be loaded."
            message={errorMessage(screenError(customFieldsQuery.error))}
            details={errorDetails(screenError(customFieldsQuery.error))}
            onRetry={() => void customFieldsQuery.refetch()}
          />
        ) : editableFields.length === 0 && archivedFields.length === 0 ? (
          <EmptyState
            title="No custom fields yet"
            description="Add custom fields in Settings to collect more details on this record type."
          />
        ) : (
          <>
            {editableFields.length > 0 ? (
              <div className={styles.customGrid}>
                {editableFields.map((field) => (
                <CustomFieldInput
                  key={field.property}
                  field={field}
                  value={values[field.property] ?? (field.kind === 'boolean' ? false : '')}
                  current={record.data[field.property]}
                  issue={issueFor(issues, field.property)}
                  onChange={(value) => {
                    setValues((current) => ({ ...current, [field.property]: value }));
                    setSaveError(null);
                  }}
                />
                ))}
              </div>
            ) : null}
            {archivedFields.length > 0 ? (
              <dl className="bc-detail-list" aria-label="Archived custom fields">
                <p className={styles.meta} style={{ margin: 0 }}>
                  Archived fields are read only.
                </p>
                {archivedFields.map((field) => (
                  <div key={field.property} style={{ display: 'contents' }}>
                    <dt>{field.label}</dt>
                    <dd>{displayValueText(record.data[field.property])}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {editableFields.length > 0 ? (
            <>
            {conflict ? (
              <div className={styles.alert} role="alert">
                <p style={{ margin: 0, fontWeight: 'var(--t-font-weight-medium)' }}>
                  Someone else changed this record.
                </p>
                <p className={styles.meta} style={{ margin: 0 }}>
                  Your changes were not saved. Refresh to see the latest values, or reapply them on the new version.
                </p>
                <div className={styles.actions}>
                  <button type="button" className="bc-button bc-button-secondary" onClick={() => void refreshConflict()}>
                    Refresh
                  </button>
                  {conflict.current ? (
                    <button
                      type="button"
                      className="bc-button"
                      disabled={saving}
                      onClick={() => void save(conflict.patch, conflict.current?.version ?? record.version)}
                    >
                      Reapply my changes
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {saveError ? (
              <p className={styles.fieldError} role="alert">
                {saveError}
              </p>
            ) : null}
            <div className={styles.actions}>
              <button
                type="button"
                className="bc-button"
                disabled={saving || !changed || issues.length > 0 || conflict !== null}
                onClick={() => void save()}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
              {!changed && !saving ? <span className={styles.status}>No custom field changes.</span> : null}
            </div>
            </>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
