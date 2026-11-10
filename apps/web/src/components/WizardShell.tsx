'use client';

import { Stepper } from '@bc/ui';
import type { StepperStep } from '@bc/ui';
import type { ReactNode } from 'react';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export type WizardShellProps = {
  steps: StepperStep[];
  title: string;
  description?: string;
  children: ReactNode;
};

export function WizardShell({ steps, title, description, children }: WizardShellProps) {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <Stepper steps={steps} aria-label="Import progress" />
      <header className="bc-stack">
        <h1>
          <Text size="xl" weight="semibold">
            {title}
          </Text>
        </h1>
        {description ? (
          <Text size="md" color="secondary">
            {description}
          </Text>
        ) : null}
      </header>
      {children}
    </main>
  );
}
