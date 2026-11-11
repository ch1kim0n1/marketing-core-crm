import Link from 'next/link';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

// Home page card above the guided import: the one-click path with a way back
// to checking every step.

export function SetupCard() {
  return (
    <div className="bc-page" style={{ paddingBlockEnd: 0 }}>
      <section className="bc-card bc-stack" aria-labelledby="setup-card-heading">
        <h2 id="setup-card-heading" style={{ margin: 0 }}>
          Set up my CRM in one click
        </h2>
        <Text size="sm" color="secondary">
          Drop your files or pick a connected account and Business Core builds your workspace for you.
        </Text>
        <Text size="sm" color="secondary">
          You can undo all of it afterwards.
        </Text>
        <div className="bc-row">
          <Link className="bc-button" href="/setup">
            Set up my CRM
          </Link>
        </div>
        <Text size="sm" color="secondary">
          <a href="#guided-import">Prefer to check every step? Use the guided import below.</a>
        </Text>
      </section>
    </div>
  );
}
