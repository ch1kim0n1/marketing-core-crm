import Link from 'next/link';

import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { MetricCards } from '../../components/MetricCards.tsx';
import { WorkspaceBrowser } from '../../components/WorkspaceBrowser.tsx';

export default function WorkspacePage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader
        title="Workspace"
        actions={<Link className="bc-button bc-button-secondary" href="/">Import a file</Link>}
      />
      <DocumentTitle title="Workspace" />
      <MetricCards />
      <WorkspaceBrowser />
    </main>
  );
}
