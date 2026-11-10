import type { Metadata } from 'next';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { SettingsScreen } from '../../components/SettingsScreen.tsx';

export const metadata: Metadata = {
  title: 'Settings · Business Core',
};

export default function SettingsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Settings" />
      <DocumentTitle title="Settings" />
      <SettingsScreen />
    </main>
  );
}
