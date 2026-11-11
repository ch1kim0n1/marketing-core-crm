'use client';

import Link from 'next/link';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  setupSourceLabel,
  type SetupItem,
  type SetupItemStatus,
} from '../../lib/setup.ts';

// One row per setup item while the run works: label, source, a status chip
// with words (never color alone), a spinner while working, the reasons a
// person is needed, and a link into the normal import page.

const STATUS_TONES: Record<SetupItemStatus, string> = {
  working: 'Working',
  needs_review: 'Needs your eyes',
  complete: 'Complete',
  failed: 'Failed',
  undone: 'Undone',
};

export function SetupProgress({ items }: { items: SetupItem[] }) {
  return (
    <ul className="bc-stack" aria-label="Setup progress">
      {items.map((item) => (
        <li key={item.import_id} className="bc-card bc-stack">
          <div className="bc-row">
            {item.status === 'working' ? (
              <span className="bc-spinner" aria-hidden="true" />
            ) : null}
            <Text size="md" weight="medium">
              {item.label}
            </Text>
            <span className="bc-tag">{setupSourceLabel(item.source)}</span>
            <span className="bc-tag" data-status={item.status}>
              {STATUS_TONES[item.status]}
            </span>
            {item.status === 'needs_review' || item.status === 'failed' ? (
              <Link href={`/imports/${item.import_id}`}>Review</Link>
            ) : null}
          </div>
          {item.records !== null ? (
            <Text size="sm" color="secondary">
              {item.records} {item.records === 1 ? 'record' : 'records'} created
            </Text>
          ) : null}
          {item.reasons.length > 0 ? (
            <ul>
              {item.reasons.map((reason) => (
                <li key={reason}>
                  <Text size="sm" color="secondary">
                    {reason}
                  </Text>
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function statusNeedsReview(item: SetupItem): boolean {
  return item.status === 'needs_review' || item.status === 'failed';
}
