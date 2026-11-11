'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { ErrorPanel } from '@bc/brand';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

import {
  AGENT_STEP_TYPES,
  authorityModeSentence,
  AUTHORITY_MODE_LABELS,
  getAgentAuthority,
  setAgentAuthority,
  STEP_TYPE_HINTS,
  STEP_TYPE_LABELS,
  useAgentPermissions,
  type AgentAuthority,
  type AgentAuthorityMode,
  type AgentStepType,
} from '../../lib/agent.ts';
import { errorDetails, errorMessage, screenError, type ScreenErrorInfo } from '../../lib/screens/errors.ts';
import { FieldError, LoadError, LoadingCard, SectionHeader } from '../settings/shared.tsx';

const MODES: readonly AgentAuthorityMode[] = ['approve', 'auto', 'never'];
const DAILY_LIMIT_MIN = 1;
const DAILY_LIMIT_MAX = 500;
const DEFAULT_DAILY_LIMIT = 20;

type DraftRule = { mode: AgentAuthorityMode; dailyLimit: string };
type Draft = Record<AgentStepType, DraftRule>;

function draftFromAuthority(authority: AgentAuthority): Draft {
  const draft = {} as Draft;
  for (const type of AGENT_STEP_TYPES) {
    const rule = authority[type];
    draft[type] = {
      mode: rule?.mode ?? 'approve',
      dailyLimit: rule?.daily_limit !== undefined ? String(rule.daily_limit) : '',
    };
  }
  return draft;
}

function authorityFromDraft(draft: Draft): AgentAuthority | { error: string } {
  const authority: AgentAuthority = {};
  for (const type of AGENT_STEP_TYPES) {
    const rule = draft[type] ?? { mode: 'approve' as const, dailyLimit: '' };
    if (rule.mode === 'auto') {
      const text = rule.dailyLimit.trim();
      const limit = text === '' ? DEFAULT_DAILY_LIMIT : Number(text);
      if (!Number.isInteger(limit) || limit < DAILY_LIMIT_MIN || limit > DAILY_LIMIT_MAX) {
        return { error: `Enter a whole number from ${DAILY_LIMIT_MIN} to ${DAILY_LIMIT_MAX} for the daily limit.` };
      }
      authority[type] = { mode: 'auto', daily_limit: limit };
    } else {
      authority[type] = { mode: rule.mode };
    }
  }
  return authority;
}

function sameDraft(a: Draft, b: Draft): boolean {
  return AGENT_STEP_TYPES.every(
    (type) => a[type]?.mode === b[type]?.mode && a[type]?.dailyLimit === b[type]?.dailyLimit,
  );
}

export function AgentPanel() {
  const queryClient = useQueryClient();
  const authorityQuery = useQuery({
    queryKey: ['agent-authority'],
    queryFn: getAgentAuthority,
    retry: false,
  });
  const permissions = useAgentPermissions();

  const [draft, setDraft] = useState<Draft | null>(null);
  const [savedDraft, setSavedDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ScreenErrorInfo | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  useEffect(() => {
    if (authorityQuery.data && draft === null) {
      const next = draftFromAuthority(authorityQuery.data);
      setDraft(next);
      setSavedDraft(next);
    }
  }, [authorityQuery.data, draft]);

  const dirty = draft !== null && savedDraft !== null && !sameDraft(draft, savedDraft);

  const update = (type: AgentStepType, patch: Partial<DraftRule>) => {
    setSavedNote(false);
    setFieldError(null);
    setDraft((current) =>
      current === null ? current : { ...current, [type]: { ...current[type], ...patch } },
    );
  };

  const save = async () => {
    if (draft === null || pending) return;
    const built = authorityFromDraft(draft);
    if ('error' in built) {
      setFieldError(built.error);
      return;
    }
    setPending(true);
    setError(null);
    setFieldError(null);
    try {
      const saved = await setAgentAuthority(built);
      const next = draftFromAuthority(saved);
      setDraft(next);
      setSavedDraft(next);
      setSavedNote(true);
      await queryClient.invalidateQueries({ queryKey: ['agent-authority'] });
    } catch (cause) {
      setError(screenError(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="bc-card bc-stack" aria-label="Agent rules">
      <SectionHeader
        title="Agent rules"
        tipLabel="agent rules"
        tip="Choose how much the assistant may do by itself for each kind of change."
      />
      <Text size="sm" color="secondary">
        The assistant can never archive, delete, send email, run imports, change the data model or
        change settings. Those actions are not part of any plan.
      </Text>
      {authorityQuery.isPending ? <LoadingCard label="Loading the agent rules…" /> : null}
      {authorityQuery.isError ? (
        <LoadError
          error={authorityQuery.error}
          title="We could not load the agent rules."
          onRetry={() => void authorityQuery.refetch()}
        />
      ) : null}
      {draft ? (
        <>
          {!permissions.canAdmin ? (
            <Text size="sm" color="secondary">
              Only workspace admins can change these rules. Ask an admin to update them.
            </Text>
          ) : null}
          <div className="bc-stack" style={{ gap: 'var(--t-spacing-4)' }}>
            {AGENT_STEP_TYPES.map((type) => {
              const rule = draft[type] ?? { mode: 'approve' as const, dailyLimit: '' };
              return (
                <div key={type} className="bc-stack" style={{ gap: 'var(--t-spacing-2)' }}>
                  <Text size="sm" weight="medium">
                    {STEP_TYPE_LABELS[type]}
                  </Text>
                  <Text size="sm" color="secondary">
                    {STEP_TYPE_HINTS[type]}
                  </Text>
                  <div className="bc-row" style={{ alignItems: 'flex-start' }}>
                    <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
                      <span className="bc-muted">
                        <Text size="sm">Permission</Text>
                      </span>
                      <select
                        className="bc-input"
                        aria-label={`Permission for ${STEP_TYPE_LABELS[type]}`}
                        value={rule.mode}
                        disabled={!permissions.canAdmin || pending}
                        onChange={(event) =>
                          update(type, { mode: event.target.value as AgentAuthorityMode })
                        }
                      >
                        {MODES.map((mode) => (
                          <option key={mode} value={mode}>
                            {AUTHORITY_MODE_LABELS[mode]}
                          </option>
                        ))}
                      </select>
                    </label>
                    {rule.mode === 'auto' ? (
                      <label className="bc-stack" style={{ gap: 'var(--t-spacing-1)' }}>
                        <span className="bc-muted">
                          <Text size="sm">Daily limit</Text>
                        </span>
                        <input
                          className="bc-input"
                          type="number"
                          inputMode="numeric"
                          min={DAILY_LIMIT_MIN}
                          max={DAILY_LIMIT_MAX}
                          step={1}
                          value={rule.dailyLimit}
                          disabled={!permissions.canAdmin || pending}
                          aria-label={`Daily limit for ${STEP_TYPE_LABELS[type]}`}
                          onChange={(event) => update(type, { dailyLimit: event.target.value })}
                        />
                      </label>
                    ) : null}
                  </div>
                  <Text size="sm" color="secondary">
                    {authorityModeSentence(rule.mode)}
                  </Text>
                </div>
              );
            })}
          </div>
          {fieldError ? <FieldError id="agent-rules-error" message={fieldError} /> : null}
          {error ? (
            <ErrorPanel
              title="The rules were not saved."
              message={errorMessage(error)}
              details={errorDetails(error)}
            />
          ) : null}
          {permissions.canAdmin ? (
            <div className="bc-row">
              <button
                type="button"
                className="bc-button"
                disabled={pending || !dirty}
                aria-busy={pending}
                onClick={() => void save()}
              >
                {pending ? 'Saving…' : 'Save rules'}
              </button>
              {savedNote ? (
                <Text size="sm" color="secondary" role="status">
                  Rules saved.
                </Text>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
