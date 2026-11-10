'use client';

import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import styles from './Stepper.module.css';

export type StepperStepState = 'pending' | 'current' | 'completed' | 'attention';

export type StepperStep = {
  key: string;
  label: string;
  state: StepperStepState;
};

export type StepperProps = {
  steps: StepperStep[];
  'aria-label'?: string;
};

const STATE_LABEL: Record<StepperStepState, string> = {
  pending: 'not started',
  current: 'current step',
  completed: 'done',
  attention: 'needs attention',
};

export function Stepper({ steps, 'aria-label': ariaLabel = 'Progress' }: StepperProps) {
  return (
    <ol className={styles.list} aria-label={ariaLabel}>
      {steps.map((step, index) => (
        <li
          key={step.key}
          className={styles.item}
          data-state={step.state}
          aria-current={step.state === 'current' ? 'step' : undefined}
        >
          <span className={styles.marker} aria-hidden="true">
            {step.state === 'completed' ? '✓' : index + 1}
          </span>
          <span className={styles.label}>
            <Text size="sm" color={step.state === 'pending' ? 'secondary' : 'primary'}>
              {step.label}
            </Text>
            <span className={styles.srOnly}>{STATE_LABEL[step.state]}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

