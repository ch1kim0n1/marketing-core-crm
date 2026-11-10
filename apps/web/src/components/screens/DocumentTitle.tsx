'use client';

import { useEffect } from 'react';

// Sets the browser tab title for a screen. Replace with usePageTitle once
// the webB pageTitle module lands after the M9 merge.
export function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    // replace with usePageTitle after M9 merge
    document.title = `${title} · Business Core`;
    return () => {
      document.title = 'Business Core';
    };
  }, [title]);
  return null;
}
