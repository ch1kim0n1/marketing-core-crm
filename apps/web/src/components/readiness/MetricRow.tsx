import Link from 'next/link';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  formatMetricValue,
  metricCountsText,
  metricExampleHref,
  readinessActionHref,
  type ReadinessMetric,
} from '../../lib/connectors.ts';
import { LevelDots } from './LevelDots.tsx';

// One metric inside an expanded area card: value, target, level dots, the
// "x of y" counts, example records and the suggested action link.
export function MetricRow({ metric }: { metric: ReadinessMetric }) {
  const counts = metricCountsText(metric);
  const examples = metric.examples ?? [];
  return (
    <li className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <Text size="sm" weight="medium">
          {metric.label}
        </Text>
        <LevelDots level={metric.level} />
      </div>
      <Text size="sm" color="secondary">
        {formatMetricValue(metric)}
        {counts ? ` (${counts})` : ''}
        {' · '}Target: {metric.target}
      </Text>
      {examples.length > 0 ? (
        <div className="bc-row" style={{ flexWrap: 'wrap' }}>
          <Text size="sm" color="secondary">
            Examples:
          </Text>
          {examples.map((example) => (
            <Link
              key={example.id}
              className="bc-button bc-button-secondary"
              href={metricExampleHref(metric.key, example.id)}
            >
              {example.label}
            </Link>
          ))}
        </div>
      ) : null}
      {metric.action ? (
        <div>
          <Link className="bc-button bc-button-secondary" href={readinessActionHref(metric.action)}>
            {metric.action.label}
          </Link>
        </div>
      ) : null}
    </li>
  );
}
