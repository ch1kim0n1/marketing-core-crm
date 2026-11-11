'use client';

import { useId, useState } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { recommendationLabel, type ReadinessArea } from '../../lib/connectors.ts';
import { LevelDots } from './LevelDots.tsx';
import { MetricRow } from './MetricRow.tsx';

// One readiness area as an expandable card. The header always shows the
// title, level dots and the Fix now / Next / Leave / No data badge; the
// metrics list opens on demand so the page stays short on a phone.
export function AreaCard({ area }: { area: ReadinessArea }) {
  const [open, setOpen] = useState(false);
  const metricsId = useId();
  const badge = recommendationLabel(area.recommendation);

  return (
    <section className="bc-card bc-stack" aria-label={area.title}>
      <button
        type="button"
        className="bc-row"
        style={{ justifyContent: 'space-between', inlineSize: '100%', textAlign: 'start' }}
        aria-expanded={open}
        aria-controls={metricsId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
          <Text size="md" weight="semibold">
            {area.title}
          </Text>
          <LevelDots level={area.level} />
        </span>
        <span className="bc-tag">{badge}</span>
      </button>
      <Text size="sm" color="secondary">
        {area.summary}
      </Text>
      {open ? (
        <ul id={metricsId} className="bc-stack" style={{ gap: 'var(--t-spacing-3)', margin: 0, paddingInlineStart: 'var(--t-spacing-4)' }}>
          {area.metrics.map((metric) => (
            <MetricRow key={metric.key} metric={metric} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
