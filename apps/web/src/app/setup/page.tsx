import type { Metadata } from 'next';

import { SetupScreen } from '../../components/setup/SetupScreen.tsx';
import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';
import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';

export const metadata: Metadata = {
  title: 'Set up my CRM · Business Core',
};

export default function SetupPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader
        title="Set up my CRM"
        description="Drop your files or pick a connected account. Business Core does the rest and you can undo it all."
      />
      <DocumentTitle title="Set up my CRM" />
      <SetupScreen />
    </main>
  );
}
