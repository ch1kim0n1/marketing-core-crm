import { CampaignsScreen } from '../../components/CampaignsScreen.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export default function CampaignsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <h1>
          <Text size="xl" weight="semibold">
            Campaigns
          </Text>
        </h1>
      </div>
      <CampaignsScreen />
    </main>
  );
}
