import Link from 'next/link';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export default function WorkspacePage() {
  return (
    <main className="bc-page bc-stack">
      <h1>
        <Text size="xl" weight="semibold">
          Your workspace
        </Text>
      </h1>
      <div className="bc-card">
        <Text size="md" color="secondary">
          This workspace is empty. Import a file to add contacts, companies and deals.
        </Text>
      </div>
      <div>
        <Link className="bc-button" href="/">
          Start an import
        </Link>
      </div>
    </main>
  );
}
