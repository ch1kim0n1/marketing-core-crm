'use client';

import type { ReactNode } from 'react';

import { ErrorPanel, InfoTip } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import { errorDetails, errorMessage, screenError } from '../../lib/screens/errors.ts';

export function LoadingCard({ label }: { label: string }) {
  return (
    <div className="bc-card bc-stack" role="status">
      <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
      <div className="bc-skeleton" style={{ blockSize: '8rem' }} />
      <Text size="md" color="secondary">
        {label}
      </Text>
    </div>
  );
}

export function LoadError({
  error,
  title,
  onRetry,
}: {
  error: unknown;
  title: string;
  onRetry: () => void;
}) {
  const info = screenError(error);
  return (
    <ErrorPanel title={title} message={errorMessage(info)} details={errorDetails(info)} onRetry={onRetry} />
  );
}

// Heading for one settings section plus the one-sentence explanation.
export function SectionHeader({ title, tip, tipLabel }: { title: string; tip: string; tipLabel: string }) {
  return (
    <div className="bc-row">
      <h2 style={{ fontSize: 'var(--t-font-size-lg)', fontWeight: 'var(--t-font-weight-semibold)', margin: 0 }}>
        {title}
      </h2>
      <InfoTip label={tipLabel}>{tip}</InfoTip>
    </div>
  );
}

// Small inline error text for form validation, tied to its field.
export function FieldError({ id, message }: { id: string; message: string | null }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" style={{ color: 'var(--t-font-color-danger)', fontSize: 'var(--t-font-size-sm)', margin: 0 }}>
      {message}
    </p>
  );
}

export function Section({ children }: { children: ReactNode }) {
  return <div className="bc-stack">{children}</div>;
}
