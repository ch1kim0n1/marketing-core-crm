import type { Metadata } from 'next';

import { KitShowcase } from './KitShowcase.tsx';

export const metadata: Metadata = {
  title: 'Design kit',
};

export default function KitPage() {
  return <KitShowcase />;
}
