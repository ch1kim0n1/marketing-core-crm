'use client';

import { ErrorPanel } from '@bc/brand';
import type { ReactNode } from 'react';

import { errorDetailsText, type ApiErrorInfo } from '../../lib/wizard.ts';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

// ErrorPanel for import flows: plain message up front, the error code shown
// small, and request id plus code in the "Copy details" block. Never renders
// stack traces or raw payloads.
export function ImportErrorPanel({
  title = 'Something went wrong',
  error,
  onRetry,
  retryLabel,
  children,
}: {
  title?: string;
  error: ApiErrorInfo;
  onRetry?: () => void;
  retryLabel?: string;
  children?: ReactNode;
}) {
  return (
    <ErrorPanel title={title} message={error.message} details={errorDetailsText(error)} onRetry={onRetry} retryLabel={retryLabel}>
      <Text size="xs" color="secondary">
        Code: {error.code}
      </Text>
      {children}
    </ErrorPanel>
  );
}
