import type { Metadata } from 'next';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { AskScreen } from '../../components/AskScreen.tsx';

export const metadata: Metadata = {
  title: 'Ask · Business Core',
};

export default function AskPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Ask" />
      <DocumentTitle title="Ask" />
      <AskScreen />
    </main>
  );
}
