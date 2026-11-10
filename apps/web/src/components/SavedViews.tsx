'use client';

import { useQuery } from '@tanstack/react-query';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  isFilterAst,
  listCrmViews,
  summarizeFilter,
  type CrmView,
} from '../lib/crm.ts';
import { extractApiError } from '../lib/wizard.ts';

function viewLabel(view: CrmView, index: number): string {
  return isFilterAst(view.filter_ast) ? summarizeFilter(view.filter_ast) : `Saved view ${index + 1}`;
}

// Saved views for the contacts table. A view is a named filter saved on the
// server; the tab strip lists them newest first and "All contacts" clears the
// applied view. Views have no name field in the contract, so tabs show the
// plain-words summary of the filter instead.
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
  onSaveView: () => void;
}) {
  const viewsQuery = useQuery({
    queryKey: ['crm-views', 'contact'],
    queryFn: () => listCrmViews('contact'),
    retry: false,
  });
  const views = viewsQuery.data ?? [];

  return (
    <div className="bc-stack">
      <div className="bc-row" role="tablist" aria-label="Saved views">
        <button
          type="button"
          role="tab"
          aria-selected={activeViewId === null}
          className={activeViewId === null ? 'bc-button' : 'bc-button bc-button-secondary'}
          onClick={() => onApplyView(null)}
        >
          All contacts
        </button>
        {views.map((view, index) => (
          <button
            key={view.id}
            type="button"
            role="tab"
            aria-selected={view.id === activeViewId}
            className={view.id === activeViewId ? 'bc-button' : 'bc-button bc-button-secondary'}
            onClick={() => onApplyView(view)}
          >
            {viewLabel(view, index)}
          </button>
        ))}
      </div>

      {viewsQuery.isPending ? (
        <Text size="sm" color="secondary">
          Loading saved views…
        </Text>
      ) : viewsQuery.isError ? (
        <div className="bc-alert bc-alert-error" role="alert">
          <Text size="sm">We could not load your saved views.</Text>
          <Text size="sm">{extractApiError(viewsQuery.error).message}</Text>
          <button
            type="button"
            className="bc-button bc-button-secondary"
            onClick={() => void viewsQuery.refetch()}
          >
            Try again
          </button>
        </div>
      ) : views.length === 0 ? (
        <Text size="sm" color="secondary">
          No saved views yet. Search or filter the table, then save the view to reuse it.
        </Text>
      ) : null}

      <div className="bc-row">
        <button
          type="button"
          className="bc-button"
          disabled={!canSave || saving}
          onClick={onSaveView}
        >
          {saving ? 'Saving…' : 'Save this view'}
        </button>
        {!canSave && !saving ? (
          <Text size="sm" color="secondary">
            {alreadySaved ? 'This view is already saved.' : 'Search or apply a view first.'}
          </Text>
        ) : null}
        {saveError ? (
          <div className="bc-alert bc-alert-error" role="alert">
            <Text size="sm">{saveError}</Text>
          </div>
        ) : null}
      </div>
    </div>
  );
}
