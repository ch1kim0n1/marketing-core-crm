import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { recordHref, recordTypeLabel } from './crm.ts';
import { shortHash } from './wizard.ts';
import { apiError } from './screens/errors.ts';

export type Schema = components['schemas'];
export type ExportJob = Schema['ExportJob'];
export type ExportCreateInput = Schema['ExportCreate'];
export type WorkspaceMember = Schema['WorkspaceMember'];

export type AuditEventRow = Schema['AuditEvent'];

export const AUDIT_PAGE_SIZE = 25;

export async function listWorkspaceMembers(): Promise<WorkspaceMember[]> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/members', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createExport(input: ExportCreateInput): Promise<ExportJob> {
  const api = createApi();
  const result = await api.POST('/v1/exports', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getExport(id: string): Promise<ExportJob> {
  const api = createApi();
  const result = await api.GET('/v1/exports/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listAuditEvents(
  cursor: string | null,
): Promise<{ rows: AuditEventRow[]; nextCursor: string | null }> {
  const api = createApi();
  const result = await api.GET('/v1/audit', {
    params: {
      query: { limit: AUDIT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return {
    rows: result.data.data as AuditEventRow[],
    nextCursor: result.data.meta?.next_cursor ?? null,
  };
}

// ------------------------------------------------------------------ wording

// Capability names to plain words, from the task spec. Unknown values are
// shown as they arrive so a new capability never disappears from the table.
const CAPABILITY_WORDS: Record<string, string> = {
  '*': 'Everything',
  'object:read': 'See records',
  'object:create': 'Add records',
  'object:update': 'Edit records',
  'object:archive': 'Remove records',
  'relation:create': 'Link records',
  'import:create': 'Start imports',
  'import:approve': 'Approve imports',
  'import:execute': 'Run imports',
  'audit:read': 'See the activity log',
  'schema:write': 'Change the data model',
  'agent:plan': 'Use the assistant tools',
  'agent:execute': 'Use the assistant tools',
  'workspace:admin': 'Manage workspace settings',
  'workspace:owner': 'Everything, including deleting the workspace',
};

export function capabilityWords(capability: string): string {
  return CAPABILITY_WORDS[capability] ?? capability;
}

export function capabilitiesText(capabilities: string[] | undefined): string {
  if (!capabilities || capabilities.length === 0) return '—';
  return capabilities.map(capabilityWords).join(', ');
}

export function roleLabel(role: string): string {
  if (!role) return '—';
  return role.charAt(0).toUpperCase() + role.slice(1);
}

// One plain sentence per standard role, shown next to the role picker.
export const ROLE_DESCRIPTIONS: Record<string, string> = {
  owner: 'Full control, including deleting the workspace.',
  admin: 'Manage members, settings, imports and the data model.',
  member: 'Work with records and run imports.',
  viewer: 'See records only.',
};

export function roleDescription(role: string): string {
  return ROLE_DESCRIPTIONS[role] ?? '';
}

export function exportStateLabel(state: string): string {
  switch (state) {
    case 'QUEUED':
      return 'Waiting to start';
    case 'RUNNING':
      return 'Building your export';
    case 'READY':
      return 'Ready to download';
    case 'FAILED':
      return 'The export failed';
    case 'EXPIRED':
      return 'This export link has expired';
    default:
      return state;
  }
}

export function exportStateHint(state: string): string {
  switch (state) {
    case 'QUEUED':
      return 'Your export is in line. This usually takes a few seconds.';
    case 'RUNNING':
      return 'Your export is being built. The page checks for progress.';
    case 'READY':
      return 'Your export is ready. The download link works for a limited time.';
    case 'FAILED':
      return 'The export could not be built. You can try again.';
    case 'EXPIRED':
      return 'The download link expired. Start a new export to get a fresh file.';
    default:
      return '';
  }
}

export function formatDateTime(value: unknown): string {
  if (typeof value !== 'string' || !value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function shortActorId(actorId: string | null | undefined): string {
  if (!actorId) return '—';
  return shortHash(actorId);
}

// ------------------------------------------------------------- audit words

// target_type values that are not object type keys get their own phrases.
const AUDIT_TARGET_PHRASES: Record<string, string> = {
  import: 'an import',
  object_type: 'the data model',
  relation: 'a link between records',
  workspace: 'the workspace',
  audit: 'the activity log',
  assistant: 'assistant work',
};

function auditTargetPhrase(targetType: string): string {
  if (AUDIT_TARGET_PHRASES[targetType]) return AUDIT_TARGET_PHRASES[targetType];
  const label = recordTypeLabel(targetType).toLowerCase();
  const article = /^[aeiou]/.test(label) ? 'an' : 'a';
  return `${article} ${label}`;
}

const AUDIT_VERBS: Record<string, string> = {
  'object:create': 'Created',
  'object:update': 'Updated',
  'object:archive': 'Removed',
  'object:read': 'Viewed',
  'import:create': 'Started',
  'import:approve': 'Approved',
  'import:execute': 'Ran',
};

const OUTCOME_SUFFIXES: Record<string, string> = {
  denied: ' (not allowed)',
  forbidden: ' (not allowed)',
  failure: ' (failed)',
  failed: ' (failed)',
  error: ' (failed)',
};

export function auditSentence(event: AuditEventRow): string {
  const target = event.target_type ?? '';
  const phrase = auditTargetPhrase(target);
  let sentence: string;
  switch (event.capability) {
    case 'relation:create':
      sentence = 'Linked two records';
      break;
    case 'schema:write':
      sentence = 'Changed the data model';
      break;
    case 'audit:read':
      sentence = 'Viewed the activity log';
      break;
    case 'agent:plan':
      sentence = 'Planned assistant work';
      break;
    case 'agent:execute':
      sentence = 'Ran assistant tools';
      break;
    default: {
      const verb = AUDIT_VERBS[event.capability];
      sentence = verb ? `${verb} ${phrase}` : `${event.capability} on ${phrase}`;
      break;
    }
  }
  const outcome = (event.outcome ?? '').toLowerCase();
  if (outcome === '' || outcome === 'success' || outcome === 'ok' || outcome === 'allowed') {
    return sentence;
  }
  return `${sentence}${OUTCOME_SUFFIXES[outcome] ?? ` (${event.outcome})`}`;
}

// The record an audit event points at, when the target is a known type.
export function auditTargetHref(event: AuditEventRow): string | null {
  if (!event.target_id) return null;
  const target = event.target_type ?? '';
  if (target === 'import') return '/';
  if (target === 'relation' || target === 'workspace' || target === 'audit') return null;
  return recordHref(target, event.target_id);
}
