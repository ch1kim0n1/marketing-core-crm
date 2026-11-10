import Link from 'next/link';

import { MetricCards } from '../../components/MetricCards.tsx';
import { WorkspaceBrowser } from '../../components/WorkspaceBrowser.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export default function WorkspacePage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <h1>
          <Text size="xl" weight="semibold">
            Your workspace
          </Text>
        </h1>
        <Link className="bc-button bc-button-secondary" href="/">
          Import a file
        </Link>
      </div>
      <MetricCards />
      <WorkspaceBrowser />
    </main>
  );
}
