'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  INSTRUCTION_MAX_LENGTH,
  INSTRUCTION_MIN_LENGTH,
  proposeAssistantPlan,
  useAgentPermissions,
  type AgentPlan,
} from '../../lib/agent.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { PlanCard } from './PlanCard.tsx';

type Failure =
  | { kind: 'generic'; info: ScreenErrorInfo }
  | { kind: 'ai-disabled' }
  | { kind: 'not-configured' }
  | { kind: 'invalid-plan' };

function failureFrom(error: unknown): Failure {
  const info = screenError(error);
  if (info.code === 'AI_DISABLED') return { kind: 'ai-disabled' };
  if (info.code === 'NOT_CONFIGURED') return { kind: 'not-configured' };
  if (info.status === 422 || info.code === 'VALIDATION_ERROR') return { kind: 'invalid-plan' };
  return { kind: 'generic', info };
}

function FailurePanel({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  if (failure.kind === 'ai-disabled') {
    return (
      <div className="bc-alert bc-alert-info" role="alert">
        <Text size="sm" weight="medium">
          AI is turned off for this workspace.
        </Text>
        <Text size="sm">
          An admin can turn it on in{' '}
          <Link href="/settings?tab=ai">Settings, AI tab</Link>.
        </Text>
      </div>
    );
  }
  if (failure.kind === 'not-configured') {
    return (
      <div className="bc-alert bc-alert-info" role="alert">
        <Text size="sm" weight="medium">
          The assistant is not set up yet.
        </Text>
        <Text size="sm">
          An admin can add a model key in{' '}
          <Link href="/settings?tab=ai">Settings, AI tab</Link>.
        </Text>
      </div>
    );
  }
  if (failure.kind === 'invalid-plan') {
    return (
      <div className="bc-alert bc-alert-error" role="alert">
        <Text size="sm" weight="medium">
          The assistant could not make a valid plan. Nothing was changed.
        </Text>
        <Text size="sm">Try saying it another way.</Text>
      </div>
    );
  }
  return (
    <ErrorPanel
      title="We could not make a plan."
      message={errorMessage(failure.info)}
      details={errorDetails(failure.info)}
      onRetry={onRetry}
    />
  );
}

export function ProposePanel() {
  const [instruction, setInstruction] = useState('');
  const [pending, setPending] = useState(false);
  const [plan, setPlan] = useState<AgentPlan | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const permissions = useAgentPermissions();

  const trimmedLength = instruction.trim().length;
  const canSubmit = !pending && trimmedLength >= INSTRUCTION_MIN_LENGTH && trimmedLength <= INSTRUCTION_MAX_LENGTH;

  const propose = async (text: string) => {
    const trimmed = text.trim();
    if (!canSubmit || trimmed === '') return;
    setPending(true);
    setFailure(null);
    setPlan(null);
    try {
      setPlan(await proposeAssistantPlan(trimmed));
    } catch (cause) {
      setFailure(failureFrom(cause));
    } finally {
      setPending(false);
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void propose(instruction);
  };

  return (
    <div className="bc-stack">
      <form className="bc-card bc-stack" aria-label="Propose changes" onSubmit={onSubmit}>
        <label className="bc-stack">
          <span className="bc-muted">
            <Text size="sm">What should the assistant change?</Text>
          </span>
          <textarea
            className="bc-input"
            rows={3}
            maxLength={INSTRUCTION_MAX_LENGTH}
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="For example: move the SEO audit deal to Proposal"
            aria-describedby="propose-counter"
          />
        </label>
        <div className="bc-row" style={{ justifyContent: 'space-between' }}>
          <Text size="sm" color="secondary" id="propose-counter">
            {instruction.length} of {INSTRUCTION_MAX_LENGTH} characters
          </Text>
          <button type="submit" className="bc-button" disabled={!canSubmit}>
            {pending ? 'Proposing…' : 'Propose changes'}
          </button>
        </div>
      </form>

      <Text size="sm" color="secondary">
        The assistant writes a plan of typed changes. A person approves it before anything changes.
        It cannot archive, delete, send email or change settings.
      </Text>

      <div aria-live="polite">
        {pending ? (
          <div className="bc-card bc-stack" role="status">
            <div className="bc-skeleton" style={{ blockSize: '1.25rem', inlineSize: '40%' }} />
            <div className="bc-skeleton" style={{ blockSize: '5rem' }} />
            <Text size="md" color="secondary">
              Writing a plan…
            </Text>
          </div>
        ) : failure ? (
          <FailurePanel failure={failure} onRetry={() => void propose(instruction)} />
        ) : plan ? (
          <PlanCard
            plan={plan}
            members={permissions.members}
            canDecide={permissions.canExecute}
            onChanged={setPlan}
          />
        ) : null}
      </div>
    </div>
  );
}
