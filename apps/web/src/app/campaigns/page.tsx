import { ScreenHeader } from '../../components/screens/ScreenHeader.tsx';

import { DocumentTitle } from '../../components/screens/DocumentTitle.tsx';
import { CampaignsScreen } from '../../components/CampaignsScreen.tsx';

export default function CampaignsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ScreenHeader title="Campaigns" />
      <DocumentTitle title="Campaigns" />
      <CampaignsScreen />
    </main>
  );
}
