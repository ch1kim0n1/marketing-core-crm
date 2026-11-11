import type { Metadata } from 'next';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { OverviewScreen } from '../../components/agent/OverviewScreen.tsx';

export const metadata: Metadata = {
  title: 'Overview · Business Core',
};

export default function OverviewPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Overview" />
      <DocumentTitle title="Overview" />
      <OverviewScreen />
    </main>
  );
}
