import type { Metadata } from 'next';

import { ConnectCallback } from '../../../components/connect/ConnectCallback.tsx';

export const metadata: Metadata = {
  title: 'Connect · Business Core',
};

export default function ConnectCallbackPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <ConnectCallback />
    </main>
  );
}
