import type { Metadata } from 'next';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { ApprovalsScreen } from '../../components/agent/ApprovalsScreen.tsx';

export const metadata: Metadata = {
  title: 'Approvals · Business Core',
};

export default function ApprovalsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Approvals" />
      <DocumentTitle title="Approvals" />
      <ApprovalsScreen />
    </main>
  );
}
