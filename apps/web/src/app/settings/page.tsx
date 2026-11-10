import type { Metadata } from 'next';

import { SettingsScreen } from '../../components/SettingsScreen.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export const metadata: Metadata = {
  title: 'Settings · Business Core',
};

export default function SettingsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <h1>
        <Text size="xl" weight="semibold">
          Settings
        </Text>
      </h1>
      <SettingsScreen />
    </main>
  );
}
