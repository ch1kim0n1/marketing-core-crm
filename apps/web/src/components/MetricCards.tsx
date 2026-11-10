'use client';

import { useQueries } from '@tanstack/react-query';
import Link from 'next/link';
import type { UseQueryResult } from '@tanstack/react-query';

import { EmptyState, ErrorPanel, InfoTip, SectionLabel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  getCrmMetric,
  METRIC_CARDS,
  metricValueText,
  type CrmMetric,
  type MetricCardDef,
} from '../lib/crm.ts';
import { errorDetails, errorMessage, screenError } from '../lib/screens/errors.ts';
import { HELP_TEXT } from '../lib/screens/helpText.ts';

function coverageText(metric: CrmMetric): string | null {
  const coverage = metric.source_coverage;
  if (typeof coverage !== 'number' || coverage >= 1) return null;
  return `Based on ${Math.round(coverage * 100)}% of records`;
}

function MetricCard({ card, query }: { card: MetricCardDef; query: UseQueryResult<CrmMetric, Error> }) {
  return (
    <section className="bc-card bc-stack" aria-label={card.label}>
      <Text size="sm" weight="medium" color="secondary">
        {card.label}
      </Text>
      {query.isPending ? (
        <div className="bc-stack" role="status" aria-label={`Loading ${card.label}`}>
          <div className="bc-skeleton" style={{ blockSize: '1rem', inlineSize: '40%' }} />
          <div className="bc-skeleton" style={{ blockSize: '2rem', inlineSize: '60%' }} />
          <Text size="sm" color="secondary">
            Loading…
          </Text>
        </div>
      ) : query.isError ? (
        <ErrorPanel
          title="We could not load this number."
          message={errorMessage(screenError(query.error))}
          details={errorDetails(screenError(query.error))}
          onRetry={() => void query.refetch()}
        />
      ) : query.data ? (
        <>
          <Text size="xl" weight="semibold">
            {query.data.value === null || query.data.value === undefined
              ? 'Not available'
              : metricValueText(query.data)}
          </Text>
          <Text size="sm" color="secondary">
            {query.data.definition}{' '}
            <InfoTip label="metric definition">{HELP_TEXT.metricDefinition}</InfoTip>
          </Text>
          {coverageText(query.data) ? (
            <Text size="sm" color="secondary">
              {coverageText(query.data)}
            </Text>
          ) : null}
          <div>
            <Link className="bc-button bc-button-secondary" href={card.href}>
              {card.linkText}
            </Link>
          </div>
        </>
      ) : null}
    </section>
  );
}

export function MetricCards() {
  const queries = useQueries({
    queries: METRIC_CARDS.map((card) => ({
      queryKey: ['crm-metric', card.key],
      queryFn: () => getCrmMetric({ metric: card.key }),
      retry: false,
    })),
  });

  // Every number is zero only when all eight requests succeeded. Null values
  // (for example mixed currencies) are not zeros and keep the cards visible.
  const allZero = queries.every((query) => query.isSuccess && query.data?.value === 0);

  return (
    <section className="bc-stack" aria-label="Workspace numbers">
      <SectionLabel>At a glance</SectionLabel>
      {allZero ? (
        <div className="bc-card">
          <EmptyState
            title="No records yet"
            description="Your workspace is empty, so every number is zero. Import a file to add contacts, deals and campaigns."
            action={
              <Link className="bc-button bc-button-secondary" href="/">
                Import a file
              </Link>
            }
          />
        </div>
      ) : null}
      <div className="bc-grid bc-stagger">
        {METRIC_CARDS.map((card, index) => (
          <MetricCard key={card.key} card={card} query={queries[index]!} />
        ))}
      </div>
    </section>
  );
}
