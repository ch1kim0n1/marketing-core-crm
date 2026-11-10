'use client';

import { InfoTip } from '@bc/brand';
import type { ReactNode } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export const SAMPLE_FILES = [
  {
    href: '/samples/contacts-sample.csv',
    name: 'contacts-sample.csv',
    sizeLabel: '750 bytes',
    description: '12 invented contacts with name, email, company and stage.',
  },
  {
    href: '/samples/companies-sample.csv',
    name: 'companies-sample.csv',
    sizeLabel: '632 bytes',
    description: '12 invented companies with name, website and industry.',
  },
] as const;

// "What columns do I need?" panel on the first wizard step. The jargon help
// (InfoTips on mapping and reconciliation) lives here because this is the
// first place those words appear in the flow.
export function SampleFilesPanel() {
  return (
    <section className="bc-card bc-stack" aria-label="What columns do I need?">
      <Text size="md" weight="semibold">
        What columns do I need?
      </Text>
      <ul className="bc-stack" style={{ gap: '0.25rem', margin: 0, paddingInlineStart: '1.25rem' }}>
        <li>
          <Text size="sm">An email or a name is enough to start. More columns give richer records.</Text>
        </li>
        <li>
          <Text size="sm">
            We call matching your columns to CRM fields mapping. <InfoTip label="mapping">{MAPPING_TIP}</InfoTip>
          </Text>
        </li>
        <li>
          <Text size="sm">
            Reconciliation is the final count of what was imported, set aside or skipped.{' '}
            <InfoTip label="reconciliation">{RECONCILIATION_TIP}</InfoTip>
          </Text>
        </li>
      </ul>
      <div className="bc-row">
        {SAMPLE_FILES.map((file) => (
          <a key={file.href} className="bc-button bc-button-secondary" href={file.href} download={file.name}>
            Download {file.name} ({file.sizeLabel})
          </a>
        ))}
      </div>
      <Text size="xs" color="secondary">
        Both files are synthetic examples. Edit them or use them as a starting point for your own export.
      </Text>
    </section>
  );
}

const MAPPING_TIP: ReactNode =
  'Mapping pairs each column in your file with a field like name or email. You can change any match before anything is imported.';
const RECONCILIATION_TIP: ReactNode =
  'After the import runs, reconciliation compares every row in your file with what landed in the workspace and tells you exactly where each row went.';
