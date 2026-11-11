'use client';

import { PageHeader, type Crumb } from '@bc/brand';
import { Stepper } from '@bc/ui';
import type { StepperStep } from '@bc/ui';
import { useEffect, useRef, type ReactNode } from 'react';

export type WizardShellProps = {
  steps: StepperStep[];
  title: string;
  description?: string;
  breadcrumbs?: readonly Crumb[];
  // Small note rendered next to the title, for example an InfoTip on jargon.
  titleAside?: ReactNode;
  // Overrides the browser tab title. Defaults to `<title> - Business Core`.
  // replace with usePageTitle after M9 merge
  documentTitle?: string;
  children: ReactNode;
};

export function WizardShell({ steps, title, description, breadcrumbs, titleAside, documentTitle, children }: WizardShellProps) {
  const tabTitle = `${documentTitle ?? title} - Business Core`;
  const previousTitle = useRef<string | null>(null);
  useEffect(() => {
    previousTitle.current = document.title;
    document.title = tabTitle;
    return () => {
      if (previousTitle.current !== null) document.title = previousTitle.current;
    };
  }, [tabTitle]);

  const currentIndex = steps.findIndex((step) => step.state === 'current');
  const currentStep = currentIndex >= 0 ? steps[currentIndex] : undefined;

  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <div className="bc-stepper">
        <Stepper steps={steps} aria-label="Import progress" />
      </div>
      {currentStep ? (
        <p className="bc-step-compact bc-muted">
          Step {currentIndex + 1} of {steps.length}: {currentStep.label}
        </p>
      ) : null}
      <PageHeader
        title={title}
        breadcrumbs={breadcrumbs}
        description={description}
        actions={titleAside}
      />
      {children}
    </main>
  );
}
