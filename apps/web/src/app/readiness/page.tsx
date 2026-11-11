import type { Metadata } from 'next';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { ReadinessScreen } from '../../components/readiness/ReadinessScreen.tsx';

export const metadata: Metadata = {
  title: 'Readiness · Business Core',
};

export default function ReadinessPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Readiness" />
      <DocumentTitle title="Readiness" />
      <ReadinessScreen />
    </main>
  );
}
