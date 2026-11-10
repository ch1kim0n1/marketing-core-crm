import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { SegmentsScreen } from '../../components/SegmentsScreen.tsx';

export default function SegmentsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Segments" />
      <DocumentTitle title="Segments" />
      <SegmentsScreen />
    </main>
  );
}
