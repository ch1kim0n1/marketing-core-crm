'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { Dialog, EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  createCustomField,
  listCustomFields,
  type CustomField,
  type CustomFieldCreate,
  type CustomFieldKind,
  type CustomFieldType,
} from '../../lib/integrations/api.ts';
import {
  CUSTOM_FIELD_KIND_LABELS,
  CUSTOM_FIELD_KIND_ORDER,
  CUSTOM_FIELD_TYPE_LABELS,
  CUSTOM_FIELD_TYPE_ORDER,
  CUSTOM_FIELD_TYPE_SINGULAR,
  fieldKeyError,
  suggestFieldKey,
} from '../../lib/integrations/words.ts';
import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';
import { FieldError, LoadError, LoadingCard, Section, SectionHeader } from './shared.tsx';

const KIND_HINTS: Record<CustomFieldKind, string> = {
  text: 'Free text up to 2,000 characters.',
  number: 'A number, like a score or a count.',
  date: 'A date in year-month-day form.',
  boolean: 'A yes or no checkbox.',
  select: 'A pick from a list of options you define.',
};

function kindLabel(kind: string): string {
  return CUSTOM_FIELD_KIND_LABELS[kind as CustomFieldKind] ?? kind;
}

function optionsText(options: string[] | undefined): string {
  return options && options.length > 0 ? options.join(', ') : '';
}

function AddFieldForm({
  type,
  onDone,
  onCancel,
}: {
  type: CustomFieldType;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [kind, setKind] = useState<CustomFieldKind>('text');
  const [optionsRaw, setOptionsRaw] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ReturnType<typeof screenError> | null>(null);

  const effectiveKey = keyTouched ? key : suggestFieldKey(label);
  const keyProblem = label.trim() === '' ? null : fieldKeyError(effectiveKey);
  const options = optionsRaw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const uniqueOptions = [...new Set(options)];
  const optionsProblem =
    kind === 'select' && uniqueOptions.length === 0
      ? 'A choice list needs at least one option.'
      : kind === 'select' && uniqueOptions.length > 50
        ? 'A choice list can have at most 50 options.'
        : kind === 'select' && uniqueOptions.some((option) => option.length > 64)
          ? 'Each option can be at most 64 characters.'
          : kind !== 'select' && optionsRaw.trim() !== ''
            ? 'Only choice lists take options.'
            : null;

  const submit = async () => {
    if (pending) return;
    const trimmedLabel = label.trim();
    if (trimmedLabel === '') {
      setError({ code: 'VALIDATION_ERROR', message: 'Give the field a name.' });
      return;
    }
    const keyProblemNow = fieldKeyError(effectiveKey);
    if (keyProblemNow) {
      setError({ code: 'VALIDATION_ERROR', message: keyProblemNow });
      return;
    }
    if (kind === 'select' && uniqueOptions.length === 0) {
      setError({ code: 'VALIDATION_ERROR', message: 'A choice list needs at least one option.' });
      return;
    }
    if (kind === 'select' && (uniqueOptions.length > 50 || uniqueOptions.some((option) => option.length > 64))) {
      setError({ code: 'VALIDATION_ERROR', message: 'Check the options: at most 50, each up to 64 characters.' });
      return;
    }
    const body: CustomFieldCreate = {
      type,
      key: effectiveKey,
      label: trimmedLabel,
      kind,
      ...(kind === 'select' ? { options: uniqueOptions } : {}),
    };
    setPending(true);
    setError(null);
    try {
      await createCustomField(body);
      await queryClient.invalidateQueries({ queryKey: ['custom-fields', type] });
      onDone();
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      className="bc-stack"
      aria-label="Add a custom field"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Field name</Text>
        </span>
        <input
          className="bc-input"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Renewal date"
          maxLength={60}
          data-autofocus
        />
      </label>
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Field kind</Text>
        </span>
        <select
          className="bc-select"
          value={kind}
          onChange={(event) => setKind(event.target.value as CustomFieldKind)}
        >
          {CUSTOM_FIELD_KIND_ORDER.map((item) => (
            <option key={item} value={item}>
              {CUSTOM_FIELD_KIND_LABELS[item]}
            </option>
          ))}
        </select>
        <Text size="sm" color="secondary">
          {KIND_HINTS[kind]}
        </Text>
      </label>
      {kind === 'select' ? (
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">Options, one per line</Text>
          </span>
          <textarea
            className="bc-input"
            rows={4}
            value={optionsRaw}
            onChange={(event) => setOptionsRaw(event.target.value)}
            placeholder={'Hot\nWarm\nCold'}
          />
          <FieldError id="cf-options-error" message={optionsProblem} />
        </label>
      ) : null}
      <label className="bc-stack">
        <span className="bc-muted">
          <Text size="sm">Field key</Text>
        </span>
        <input
          className="bc-input"
          value={effectiveKey}
          onChange={(event) => {
            setKeyTouched(true);
            setKey(event.target.value);
          }}
          aria-invalid={keyProblem !== null}
          aria-describedby={keyProblem ? 'cf-key-error' : undefined}
        />
        <Text size="sm" color="secondary">
          The key is how the field is named in the data. It becomes cf_{effectiveKey || '…'} on every{' '}
          {CUSTOM_FIELD_TYPE_SINGULAR[type]} record.
        </Text>
        <FieldError id="cf-key-error" message={keyProblem} />
      </label>
      {error ? (
        <ErrorPanel
          title="The field was not added."
          message={errorMessage(error)}
          details={errorDetails(error)}
        />
      ) : null}
      <div className="bc-row">
        <button type="submit" className="bc-button" disabled={pending}>
          {pending ? 'Adding…' : 'Add field'}
        </button>
        <button type="button" className="bc-button bc-button-secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function FieldList({ type }: { type: CustomFieldType }) {
  const fieldsQuery = useQuery({
    queryKey: ['custom-fields', type],
    queryFn: () => listCustomFields(type),
    retry: false,
  });

  if (fieldsQuery.isPending) {
    return <LoadingCard label="Loading custom fields…" />;
  }
  if (fieldsQuery.isError) {
    return (
      <LoadError
        error={fieldsQuery.error}
        title="We could not load the custom fields."
        onRetry={() => void fieldsQuery.refetch()}
      />
    );
  }
  const fields = fieldsQuery.data ?? [];
  if (fields.length === 0) {
    return (
      <div className="bc-card">
        <EmptyState
          title="No custom fields yet"
          description={`Add a field to keep extra details on ${CUSTOM_FIELD_TYPE_LABELS[type].toLowerCase()}.`}
        />
      </div>
    );
  }
  return (
    <section className="bc-card" aria-label={`${CUSTOM_FIELD_TYPE_LABELS[type]} custom fields`}>
      <div className="bc-table-scroll">
      <table className="bc-data-table">
        <caption className="bc-muted">Custom fields on {CUSTOM_FIELD_TYPE_LABELS[type].toLowerCase()}.</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Kind</th>
            <th scope="col">Key</th>
            <th scope="col">Options</th>
          </tr>
        </thead>
        <tbody>
          {fields.map((field: CustomField) => (
            <tr key={field.property}>
              <td>{field.label}</td>
              <td>{kindLabel(field.kind)}</td>
              <td>
                <code>{field.property}</code>
              </td>
              <td>{optionsText(field.options) || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </section>
  );
}

export function CustomFieldsPanel() {
  const [type, setType] = useState<CustomFieldType>('contact');
  const [adding, setAdding] = useState(false);

  return (
    <Section>
      <SectionHeader
        title="Custom fields"
        tipLabel="custom fields"
        tip="Custom fields are extra details you add to a record type, like a renewal date or a plan tier."
      />
      <div className="bc-card bc-stack">
        <label className="bc-stack" style={{ maxInlineSize: '20rem' }}>
          <span className="bc-muted">
            <Text size="sm">Record type</Text>
          </span>
          <select
            className="bc-select"
            value={type}
            onChange={(event) => setType(event.target.value as CustomFieldType)}
          >
            {CUSTOM_FIELD_TYPE_ORDER.map((item) => (
              <option key={item} value={item}>
                {CUSTOM_FIELD_TYPE_LABELS[item]}
              </option>
            ))}
          </select>
        </label>
        <div className="bc-row">
          <button type="button" className="bc-button" onClick={() => setAdding(true)}>
            Add a field
          </button>
        </div>
        <Text size="sm" color="secondary">
          Fields can be added but not removed yet. Removing one needs a data cleanup step first.
        </Text>
      </div>
      <FieldList type={type} />
      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add a custom field"
        description={`The new field appears on every ${CUSTOM_FIELD_TYPE_SINGULAR[type]} record.`}
        size="md"
      >
        {adding ? (
          <AddFieldForm
            type={type}
            onDone={() => setAdding(false)}
            onCancel={() => setAdding(false)}
          />
        ) : null}
      </Dialog>
    </Section>
  );
}
