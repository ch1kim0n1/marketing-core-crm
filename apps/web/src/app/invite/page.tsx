import type { Metadata } from 'next';

import { InviteScreen } from '../../components/invite/InviteScreen.tsx';

export const metadata: Metadata = {
  title: 'Invitation · Business Core',
};

export default function InvitePage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <InviteScreen />
    </main>
  );
}
