'use client';

import { ConfirmDialog, Dialog, ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';
import { useState } from 'react';
import type { FormEvent } from 'react';

import { cellText } from '../../lib/crm.ts';
import {
  approveAgentPlan,
  changeFieldLabel,
  formatDateTime,
  outcomeLabel,
  outcomeMark,
  planActorLabel,
  planAgeText,
  planIsExpired,
  planStateLabel,
  rejectAgentPlan,
  sourceLabel,
  undoAgentPlan,
  undoConsequence,
  type AgentPlan,
  type AgentStepView,
} from '../../lib/agent.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import type { WorkspaceMember } from '../../lib/settings.ts';

const REJECT_REASON_MAX = 200;

type BusyAction = 'approve' | 'reject' | 'undo' | null;

function StepOutcome({ step }: { step: AgentStepView }) {
  const outcome = step.outcome;
  if (!outcome) return null;
  const result = outcome.result as Record<string, unknown> | null;
  const failedError =
    outcome.state === 'failed' && result && typeof result.error === 'string' ? result.error : null;
  return (
    <Text size="sm" color={outcome.state === 'failed' ? undefined : 'secondary'}>
      <span aria-hidden="true">{outcomeMark(outcome.state)} </span>
      {outcomeLabel(outcome.state)}
      {failedError ? `: ${failedError}` : ''}
    </Text>
  );
}

function StepItem({ step }: { step: AgentStepView }) {
  return (
    <li className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
      <Text size="sm">{step.preview.summary}</Text>
      {step.preview.changes.map((change, index) => (
        <Text key={`${change.field}-${index}`} size="sm" color="secondary">
          {changeFieldLabel(change.field)}: {cellText(change.before)} → {cellText(change.after)}
        </Text>
      ))}
      <StepOutcome step={step} />
    </li>
  );
}

function RejectDialog({
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    onConfirm(reason);
  };

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title="Reject this plan?"
      description="The proposed changes are not applied. You can say why below."
      size="sm"
      footer={
        <form onSubmit={submit} className="bc-row" style={{ justifyContent: 'flex-end', width: '100%' }}>
          <button type="button" className="bc-button bc-button-secondary" onClick={onCancel} disabled={busy}>
            Keep it
          </button>
          <button type="submit" className="bc-button" disabled={busy}>
            {busy ? 'Rejecting…' : 'Reject plan'}
          </button>
        </form>
      }
    >
      <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
        <span className="bc-muted">
          <Text size="sm">Reason (optional)</Text>
        </span>
        <textarea
          className="bc-input"
          rows={3}
          maxLength={REJECT_REASON_MAX}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Why is this plan not right?"
        />
      </label>
    </Dialog>
  );
}

export type PlanCardProps = {
  plan: AgentPlan;
  members?: readonly WorkspaceMember[];
  // False for people without agent:execute: they see the plan and the
  // "Sent to an approver" note instead of decision controls.
  canDecide?: boolean;
  onChanged?: (plan: AgentPlan) => void;
};

export function PlanCard({ plan, members, canDecide = true, onChanged }: PlanCardProps) {
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);

  const expired = planIsExpired(plan);
  // The API reports elapsed proposals as EXPIRED; both spellings land here.
  const open = plan.state === 'PROPOSED' || plan.state === 'EXPIRED';
  const decided = plan.state === 'DONE' || plan.state === 'FAILED' || plan.state === 'REJECTED' || plan.state === 'UNDONE';

  const run = async (action: Exclude<BusyAction, null>, work: () => Promise<AgentPlan>) => {
    if (busy !== null) return;
    setBusy(action);
    setError(null);
    try {
      const updated = await work();
      onChanged?.(updated);
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setBusy(null);
    }
  };

  const approve = () => void run('approve', () => approveAgentPlan(plan.id));
  const reject = (reason: string) => {
    setRejectOpen(false);
    void run('reject', () => rejectAgentPlan(plan.id, reason));
  };
  const undo = () => {
    setUndoOpen(false);
    void run('undo', () => undoAgentPlan(plan.id));
  };

  const metaParts = [
    `Proposed by ${planActorLabel(plan, members)}`,
    planAgeText(plan),
  ];
  if (open && !expired) metaParts.push(`Expires ${formatDateTime(plan.expires_at)}`);
  if (expired) metaParts.push('Expired');

  return (
    <article className="bc-card bc-stack" aria-label={plan.title}>
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <Text size="md" weight="semibold">
          {plan.title}
        </Text>
        <span className="bc-row" style={{ gap: 'var(--t-spacing-2)' }}>
          {plan.auto ? <span className="bc-tag">Automatic</span> : null}
          <span className="bc-tag">{sourceLabel(plan.source)}</span>
          <span className="bc-tag">{planStateLabel(plan.state)}</span>
        </span>
      </div>
      <Text size="sm" color="secondary">
        {metaParts.join(' · ')}
      </Text>

      <ol className="bc-stack" style={{ gap: 'var(--t-spacing-3)', listStyle: 'none', margin: 0, padding: 0 }}>
        {plan.steps.map((step) => (
          <StepItem key={step.step} step={step} />
        ))}
      </ol>

      {plan.state === 'REJECTED' && plan.reject_reason ? (
        <Text size="sm" color="secondary">
          Reason: {plan.reject_reason}
        </Text>
      ) : null}
      {plan.state === 'FAILED' && plan.execution_error ? (
        <Text size="sm">{plan.execution_error}</Text>
      ) : null}
      {decided && plan.decided_at ? (
        <Text size="sm" color="secondary">
          Decided {formatDateTime(plan.decided_at)}
        </Text>
      ) : null}
      {plan.state === 'UNDONE' && plan.undone_at ? (
        <Text size="sm" color="secondary">
          Undone {formatDateTime(plan.undone_at)}
        </Text>
      ) : null}

      {error ? (
        <ErrorPanel title="That did not work." message={errorMessage(error)} details={errorDetails(error)} />
      ) : null}

      <div className="bc-row">
        {open ? (
          expired ? (
            <>
              <button type="button" className="bc-button" disabled>
                Approve
              </button>
              <button type="button" className="bc-button bc-button-secondary" disabled>
                Reject
              </button>
              <Text size="sm" color="secondary">
                This plan expired, so it cannot be approved.
              </Text>
            </>
          ) : canDecide ? (
            <>
              <button
                type="button"
                className="bc-button"
                disabled={busy !== null}
                aria-busy={busy === 'approve'}
                onClick={approve}
              >
                {busy === 'approve' ? 'Approving…' : 'Approve'}
              </button>
              <button
                type="button"
                className="bc-button bc-button-secondary"
                disabled={busy !== null}
                onClick={() => setRejectOpen(true)}
              >
                Reject
              </button>
            </>
          ) : (
            <Text size="sm" color="secondary">
              Sent to an approver.
            </Text>
          )
        ) : null}
        {plan.state === 'DONE' && canDecide ? (
          <button
            type="button"
            className="bc-button bc-button-secondary"
            disabled={busy !== null}
            aria-busy={busy === 'undo'}
            onClick={() => setUndoOpen(true)}
          >
            {busy === 'undo' ? 'Undoing…' : 'Undo'}
          </button>
        ) : null}
      </div>

      <RejectDialog
        open={rejectOpen}
        busy={busy === 'reject'}
        onCancel={() => setRejectOpen(false)}
        onConfirm={reject}
      />
      <ConfirmDialog
        open={undoOpen}
        onConfirm={undo}
        onCancel={() => setUndoOpen(false)}
        title="Undo this plan?"
        consequence={undoConsequence(plan)}
        confirmLabel="Undo plan"
        cancelLabel="Keep it"
        busy={busy === 'undo'}
      />
    </article>
  );
}
