'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { EmptyState, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  isFilterAst,
  listCrmViews,
  summarizeFilter,
  type CrmView,
} from '../lib/crm.ts';
import { errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { viewName } from '../lib/screens/viewNames.ts';

function viewLabel(view: CrmView, index: number): string {
  return viewName(view.id) ?? (isFilterAst(view.filter_ast) ? summarizeFilter(view.filter_ast) : `Saved view ${index + 1}`);
}

// Saved views for the contacts table. A view is a saved filter on the server;
// the contract has create and list only, so there is no rename or delete. The
// name the user types is kept locally because the view schema has no name
// field; without one the tab shows the plain-words summary of the filter.
export function ContactViewsBar({
  activeViewId,
  canSave,
  alreadySaved,
  saving,
  saveError,
  onApplyView,
  onSaveView,
}: {
  activeViewId: string | null;
  canSave: boolean;
  alreadySaved: boolean;
  saving: boolean;
  saveError: string | null;
  onApplyView: (view: CrmView | null) => void;
  onSaveView: (name: string) => void;
}) {
  const viewsQuery = useQuery({
    queryKey: ['crm-views', 'contact'],
    queryFn: () => listCrmViews('contact'),
    retry: false,
  });
  const views = viewsQuery.data ?? [];
  const [name, setName] = useState('');

  const save = () => {
    onSaveView(name);
    setName('');
  };

  return (
    <div className="bc-stack">
      <label className="bc-row">
        <span className="bc-muted">
          <Text size="sm">Saved view</Text>
        </span>
        <select
          className="bc-select"
          aria-label="Saved view"
          value={activeViewId ?? ''}
          onChange={(event) => {
            const picked = views.find((view) => view.id === event.target.value);
            onApplyView(picked ?? null);
          }}
        >
          <option value="">All contacts</option>
          {views.map((view, index) => (
            <option key={view.id} value={view.id}>
              {viewLabel(view, index)}
            </option>
          ))}
        </select>
      </label>

      {viewsQuery.isPending ? (
        <Text size="sm" color="secondary">
          Loading saved views…
        </Text>
      ) : viewsQuery.isError ? (
        <ErrorPanel
          title="We could not load your saved views."
          message={errorMessage(screenError(viewsQuery.error))}
          details={errorDetails(screenError(viewsQuery.error))}
          onRetry={() => void viewsQuery.refetch()}
        />
      ) : views.length === 0 ? (
        <EmptyState
          title="No saved views yet"
          description="Search or filter the table, then save the view to reuse it."
          action={
            <button
              type="button"
              className="bc-button"
              disabled={!canSave || saving}
              onClick={save}
            >
              {saving ? 'Saving…' : 'Save this view'}
            </button>
          }
        />
      ) : null}

      <div className="bc-row">
        <input
          className="bc-input"
          aria-label="View name"
          placeholder="Name this view"
          value={name}
          maxLength={128}
          onChange={(event) => setName(event.target.value)}
        />
        <button
          type="button"
          className="bc-button"
          disabled={!canSave || saving}
          onClick={save}
        >
          {saving ? 'Saving…' : 'Save view'}
        </button>
        {!canSave && !saving ? (
          <Text size="sm" color="secondary">
            {alreadySaved ? 'This view is already saved.' : 'Search or add a filter first.'}
          </Text>
        ) : null}
        {saveError ? (
          <ErrorPanel title="We could not save the view." message={saveError} />
        ) : null}
      </div>
    </div>
  );
}
