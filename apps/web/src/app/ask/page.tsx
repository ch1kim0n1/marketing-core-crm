import type { Metadata } from 'next';

import { AskScreen } from '../../components/AskScreen.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export const metadata: Metadata = {
  title: 'Ask · Business Core',
};

export default function AskPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <h1>
        <Text size="xl" weight="semibold">
          Ask
        </Text>
      </h1>
      <AskScreen />
    </main>
  );
}
