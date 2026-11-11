import type { Metadata } from 'next';

import { PlaybooksScreen } from '../../components/playbooks/PlaybooksScreen.tsx';
import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';
import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';

export const metadata: Metadata = {
  title: 'Playbooks · Business Core',
};

export default function PlaybooksPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader
        title="Playbooks"
        description="Checklists you can start on a record and tick off as you go."
      />
      <DocumentTitle title="Playbooks" />
      <PlaybooksScreen />
    </main>
  );
}
