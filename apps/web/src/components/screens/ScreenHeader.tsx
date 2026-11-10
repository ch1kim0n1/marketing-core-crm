'use client';

import { PageHeader } from '@bc/brand';
import type { PageHeaderProps } from '@bc/brand';

// Client boundary around the brand PageHeader. The '@bc/brand' barrel pulls in
// client-only modules (Toast, Dialog, ...) that React Server Components cannot
// import, so screen pages render the header through this wrapper instead.
export function ScreenHeader(props: PageHeaderProps) {
  return <PageHeader {...props} />;
}
