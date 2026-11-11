import { useEffect, useState } from 'react';

import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { getTokenClaims } from './auth/session.ts';
import { recordTypeLabel } from './crm.ts';
import { currentPrincipalId } from './record/api.ts';
import { apiError } from './screens/errors.ts';
import { timeAgo } from './shell/bell.ts';
import {
  capabilityWords,
  formatDateTime,
  listWorkspaceMembers,
  roleLabel,
  type WorkspaceMember,
} from './settings.ts';

// Client helpers for the M11b governed agent surface: typed plans, the
// approvals queue, the management overview, delegation rules and the Ask
// propose flow. Every call goes through the generated OpenAPI client like
// the other lib modules.

export type Schema = components['schemas'];
export type AgentPlan = Schema['AgentPlan'];
export type AgentStepView = Schema['AgentStepView'];
export type AgentStepType = AgentStepView['type'];
export type AgentPlanState = AgentPlan['state'];
export type AgentStepOutcome = NonNullable<AgentStepView['outcome']>;
export type AgentAuthority = Schema['AgentAuthority'];
export type AgentAuthorityRule = Schema['AgentAuthorityRule'];
export type AgentAuthorityMode = AgentAuthorityRule['mode'];
export type ManagementSummary = Schema['ManagementSummary'];
export type ManagementPerson = ManagementSummary['people'][number];
export type ManagementRecentEvent = ManagementSummary['recent'][number];
export type ActionLogEntry = Schema['ActionLogEntry'];

export const AGENT_PLANS_PAGE_SIZE = 100;
export const AGENT_PENDING_POLL_MS = 60_000;
export const INSTRUCTION_MIN_LENGTH = 3;
export const INSTRUCTION_MAX_LENGTH = 1000;

// ------------------------------------------------------------------ fetch

export async function listAgentPlans(input?: {
  state?: AgentPlanState;
  cursor?: string | null;
  limit?: number;
}): Promise<{ rows: AgentPlan[]; nextCursor: string | null }> {
  const api = createApi();
  const result = await api.GET('/v1/agent/plans', {
    params: {
      query: {
        ...(input?.state ? { state: input.state } : {}),
        limit: input?.limit ?? AGENT_PLANS_PAGE_SIZE,
        ...(input?.cursor ? { cursor: input.cursor } : {}),
      },
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return { rows: result.data.data, nextCursor: result.data.meta?.next_cursor ?? null };
}

// Every plan page, for screens that split open and decided client side.
export async function listAllAgentPlans(): Promise<AgentPlan[]> {
  const rows: AgentPlan[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const result = await listAgentPlans({ cursor });
    rows.push(...result.rows);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return rows;
}

export async function getAgentPlan(id: string): Promise<AgentPlan> {
  const api = createApi();
  const result = await api.GET('/v1/agent/plans/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// Approve, reject and undo are person decisions, so they carry the session
// headers only; the OpenAPI contract gives them no Idempotency-Key.
export async function approveAgentPlan(id: string): Promise<AgentPlan> {
  const api = createApi();
  const result = await api.POST('/v1/agent/plans/{id}/approve', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function rejectAgentPlan(id: string, reason?: string): Promise<AgentPlan> {
  const api = createApi();
  const result = await api.POST('/v1/agent/plans/{id}/reject', {
    params: { path: { id }, header: await sessionHeaders() },
    body: reason && reason.trim() !== '' ? { reason: reason.trim() } : {},
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function undoAgentPlan(id: string): Promise<AgentPlan> {
  const api = createApi();
  const result = await api.POST('/v1/agent/plans/{id}/undo', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getAgentPendingCount(): Promise<number> {
  const api = createApi();
  const result = await api.GET('/v1/agent/plans/pending-count', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data.count;
}

export async function listAgentActions(input?: {
  cursor?: string | null;
  limit?: number;
}): Promise<{ rows: ActionLogEntry[]; nextCursor: string | null }> {
  const api = createApi();
  const result = await api.GET('/v1/agent/actions', {
    params: {
      query: {
        limit: input?.limit ?? 50,
        ...(input?.cursor ? { cursor: input.cursor } : {}),
      },
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return { rows: result.data.data, nextCursor: result.data.meta?.next_cursor ?? null };
}

export async function getAgentAuthority(): Promise<AgentAuthority> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/agent-authority', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function setAgentAuthority(authority: AgentAuthority): Promise<AgentAuthority> {
  const api = createApi();
  const result = await api.PUT('/v1/workspace/agent-authority', {
    params: { header: await sessionHeaders() },
    body: authority,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getManagementSummary(days: number): Promise<ManagementSummary> {
  const api = createApi();
  const result = await api.GET('/v1/management/summary', {
    params: { query: { days }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function proposeAssistantPlan(instruction: string): Promise<AgentPlan> {
  const api = createApi();
  const result = await api.POST('/v1/assistant/plan', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: { instruction },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ----------------------------------------------------------------- wording

export const AGENT_STEP_TYPES: readonly AgentStepType[] = [
  'object.create',
  'object.update',
  'deal.move_stage',
  'relation.create',
  'playbook.start',
];

export const STEP_TYPE_LABELS: Record<AgentStepType, string> = {
  'object.create': 'Add records',
  'object.update': 'Edit records',
  'deal.move_stage': 'Move deal stages',
  'relation.create': 'Link records',
  'playbook.start': 'Start playbooks',
};

export const STEP_TYPE_HINTS: Record<AgentStepType, string> = {
  'object.create': 'The assistant can add new contacts, companies, deals, leads and campaigns.',
  'object.update': 'The assistant can change fields on existing records.',
  'deal.move_stage': 'The assistant can move deals to another pipeline stage.',
  'relation.create': 'The assistant can link records that belong together.',
  'playbook.start': 'The assistant can start a playbook checklist on a record.',
};

export const AUTHORITY_MODE_LABELS: Record<AgentAuthorityMode, string> = {
  approve: 'Ask a person first',
  auto: 'Run by itself',
  never: 'Never allow',
};

// One plain sentence under each delegation option, from the task spec.
export function authorityModeSentence(mode: AgentAuthorityMode): string {
  switch (mode) {
    case 'approve':
      return 'Every plan waits for a person to approve it before anything changes.';
    case 'auto':
      return 'Plans of this kind run by themselves, up to the daily limit.';
    case 'never':
      return 'The assistant can never make this kind of change.';
  }
}

export function planStateLabel(state: AgentPlanState): string {
  switch (state) {
    case 'PROPOSED':
      return 'Waiting for review';
    case 'DONE':
      return 'Done';
    case 'FAILED':
      return 'Failed';
    case 'REJECTED':
      return 'Rejected';
    case 'EXPIRED':
      return 'Expired';
    case 'UNDONE':
      return 'Undone';
  }
}

export function sourceLabel(source: AgentPlan['source']): string {
  return source === 'assistant' ? 'Assistant' : 'API';
}

export const OPEN_PLAN_STATES: readonly AgentPlanState[] = ['PROPOSED', 'EXPIRED'];
export const DECIDED_PLAN_STATES: readonly AgentPlanState[] = ['DONE', 'FAILED', 'REJECTED', 'UNDONE'];

// EXPIRED is computed on read by the API; the mock and a fresh proposal can
// also look expired by the clock, so both checks live here.
export function planIsExpired(plan: AgentPlan, now: number = Date.now()): boolean {
  if (plan.state === 'EXPIRED') return true;
  if (plan.state !== 'PROPOSED') return false;
  const expiry = Date.parse(plan.expires_at);
  return !Number.isNaN(expiry) && expiry <= now;
}

export function planIsOpen(plan: AgentPlan, now: number = Date.now()): boolean {
  return plan.state === 'PROPOSED' && !planIsExpired(plan, now);
}

export function planIsDecided(plan: AgentPlan): boolean {
  return DECIDED_PLAN_STATES.includes(plan.state);
}

// Who proposed the plan: the member email when the members list knows the
// principal, otherwise a short id. Mirrors memberLabel in MembersPanel.
export function planActorLabel(plan: AgentPlan, members: readonly WorkspaceMember[] | undefined): string {
  const member = members?.find((item) => item.principal_id === plan.principal_id);
  if (member) return member.email ?? `member ${member.principal_id.slice(0, 8)}`;
  return `member ${plan.principal_id.slice(0, 8)}`;
}

export function memberHasCapability(member: WorkspaceMember | undefined, capability: string): boolean {
  if (!member) return false;
  return member.capabilities.includes('*') || member.capabilities.includes(capability);
}

export function outcomeLabel(state: AgentStepOutcome['state']): string {
  switch (state) {
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'undone':
      return 'Undone';
    case 'skipped':
      return 'Skipped';
  }
}

const OUTCOME_MARKS: Record<AgentStepOutcome['state'], string> = {
  done: '✓',
  failed: '✕',
  undone: '↩',
  skipped: '·',
};

export function outcomeMark(state: AgentStepOutcome['state']): string {
  return OUTCOME_MARKS[state];
}

export function changeFieldLabel(field: string): string {
  return field.replaceAll('_', ' ');
}

export function planAgeText(plan: AgentPlan): string {
  return timeAgo(plan.created_at);
}

export { formatDateTime };

// What undo puts back, one phrase per step type, for the confirm dialog.
const UNDO_STEP_PHRASES: Record<AgentStepType, string> = {
  'object.create': 'the record it added will be removed',
  'object.update': 'the previous field values will be put back',
  'deal.move_stage': 'the deal will return to its previous stage',
  'relation.create': 'the link it created will be removed',
  'playbook.start': 'the playbook run will be stopped if nothing in it was ticked',
};

export function undoConsequence(plan: AgentPlan): string {
  const phrases = [...new Set(plan.steps.map((step) => UNDO_STEP_PHRASES[step.type]))];
  return `Undo this plan? ${phrases.join('; ')}.`;
}

// ------------------------------------------------------- permissions hook

export type AgentPermissions = {
  members: WorkspaceMember[] | undefined;
  ownMember: WorkspaceMember | undefined;
  canExecute: boolean;
  canAdmin: boolean;
  isOwner: boolean;
};

// The signed-in person's own member row, matched the same way MembersPanel
// does: principal id claim first, sign-in email second. While the members
// list is loading or the person cannot be identified, canExecute and canAdmin
// stay true and the API answers 403 with its own message, matching the
// MembersPanel convention.
export function useAgentPermissions(): AgentPermissions {
  const [members, setMembers] = useState<WorkspaceMember[] | undefined>(undefined);
  const [ownMember, setOwnMember] = useState<WorkspaceMember | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listWorkspaceMembers();
        if (cancelled) return;
        setMembers(rows);
        const principalId = await currentPrincipalId();
        const email = getTokenClaims().email?.toLowerCase() ?? null;
        const match =
          rows.find((member) => member.principal_id === principalId) ??
          (email !== null
            ? rows.find((member) => member.email?.toLowerCase() === email)
            : undefined);
        if (!cancelled) setOwnMember(match);
      } catch {
        if (!cancelled) setMembers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const isOwner = ownMember?.role === 'owner' || memberHasCapability(ownMember, 'workspace:owner');
  const identified = ownMember !== undefined;
  const canExecute = !identified || memberHasCapability(ownMember, 'agent:execute');
  const canAdmin =
    !identified || isOwner || memberHasCapability(ownMember, 'workspace:admin');
  return { members, ownMember, canExecute, canAdmin, isOwner };
}

// -------------------------------------------------------- pending count

// Open-plan count for the Approvals nav badge. Refreshes on window focus and
// every AGENT_PENDING_POLL_MS. Returns null when the count is unknown or the
// caller may not see plans (403), which hides the badge.
export function useAgentPendingCount(): number | null {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const value = await getAgentPendingCount();
        if (!stopped) setCount(value);
      } catch (error) {
        const status =
          error && typeof error === 'object' && 'status' in error
            ? (error as { status?: unknown }).status
            : undefined;
        if (!stopped && status === 403) setCount(null);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), AGENT_PENDING_POLL_MS);
    window.addEventListener('focus', load);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
    };
  }, []);

  return count;
}

// ------------------------------------------------------- overview wording

const RECENT_OUTCOME_WORDS: Record<string, string> = {
  ok: 'done',
  success: 'done',
  allowed: 'done',
  failed: 'failed',
  error: 'failed',
  denied: 'not allowed',
  forbidden: 'not allowed',
};

function recentTargetLabel(targetType: string): string {
  if (targetType === 'agent_plan') return 'a plan';
  if (targetType === 'workspace_settings') return 'workspace settings';
  if (targetType === 'import') return 'an import';
  const label = recordTypeLabel(targetType).toLowerCase();
  return `${/^[aeiou]/.test(label) ? 'an' : 'a'} ${label}`;
}

// One plain line for the management overview's recent activity list.
export function recentActivityText(
  event: ManagementRecentEvent,
  emailFor: (principalId: string) => string | null,
): string {
  const actor =
    event.actor_id === null
      ? 'The workspace'
      : (emailFor(event.actor_id) ?? `member ${event.actor_id.slice(0, 8)}`);
  const outcome = (event.outcome ?? '').toLowerCase();
  const outcomeWord = RECENT_OUTCOME_WORDS[outcome] ?? (outcome === '' ? 'done' : outcome);
  return `${actor}: ${capabilityWords(event.capability)} on ${recentTargetLabel(event.target_type)} (${outcomeWord})`;
}

export function actorEmailMap(people: readonly ManagementPerson[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const person of people) {
    if (person.email) map.set(person.principal_id, person.email);
  }
  return map;
}

export function personLabel(person: ManagementPerson): string {
  return person.email ?? `member ${person.principal_id.slice(0, 8)}`;
}

export { roleLabel };
