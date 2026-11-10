import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { PipelineBoard } from '../../components/PipelineBoard.tsx';

export default function PipelinePage() {
  return (
    <main id="main" className="bc-page bc-page-wide bc-stack bc-step-enter">
      <ScreenHeader title="Pipeline" />
      <DocumentTitle title="Pipeline" />
      <PipelineBoard />
    </main>
  );
}
