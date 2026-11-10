import { type FilterAst, type ObjectRecord, type TenantTx } from '@bc/contracts';

import { isUuid } from '../tenancy.ts';
import { isPlainObject, validationFailed } from '../validate.ts';
import type { ErrorDetail } from '../envelope.ts';
import type { AssistantStore } from './model.ts';

// Steps 1 and 2 of the assistant contract (CONTRACTS.md assistant-export-members):
// validate AssistantAsk, apply the in-memory rate limits, then run deterministic
// retrieval. No model is involved here.

export const ASSISTANT_PER_MINUTE = 10;
export const ASSISTANT_DEFAULT_DAILY_CAP = 200;
const MAX_QUESTION_WORDS = 8;
const MAX_RECORDS_PER_TYPE = 8;
const MAX_CONTEXT_REFS = 10;
const MAX_TOTAL_RECORDS = 30;
const MAX_FIELD_CHARS = 200;
const MAX_BLOCK_CHARS = 6000;
export const MAX_SNIPPET_CHARS = 300;

// Object type keys searched for question words, sorted for deterministic order.
export const ASSISTANT_TYPE_KEYS = [
  'activity',
  'campaign',
  'company',
  'contact',
  'deal',
  'lead',
  'segment',
] as const;

// Text fields searched with contains filters, sorted for deterministic order.
export const ASSISTANT_SEARCH_FIELDS = [
  'channel',
  'domain',
  'email',
  'industry',
  'name',
  'notes',
  'source',
  'stage',
  'status',
  'title',
  'type',
] as const;

const STOPWORDS = new Set([
  'about',
  'all',
  'and',
  'any',
  'are',
  'been',
  'but',
  'can',
  'could',
  'did',
  'does',
  'each',
  'for',
  'from',
  'had',
  'has',
  'have',
  'her',
  'here',
  'his',
  'how',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'may',
  'might',
  'must',
  'not',
  'of',
  'on',
  'or',
  'our',
  'shall',
  'she',
  'should',
  'so',
  'such',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

export interface AssistantAskInput {
  readonly question: string;
  readonly context_refs?: readonly string[];
}

export function parseAssistantAsk(body: unknown): AssistantAskInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'question' && key !== 'context_refs') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const question = body.question;
  // maxLength counts Unicode code points, not UTF-16 units.
  const questionLength = typeof question === 'string' ? [...question].length : 0;
  if (typeof question !== 'string' || questionLength < 1 || questionLength > 1000) {
    errors.push({ path: 'question', reason: question === undefined ? 'required' : 'invalid' });
  }
  let contextRefs: string[] | undefined;
  if ('context_refs' in body && body.context_refs !== undefined) {
    const raw = body.context_refs;
    if (!Array.isArray(raw) || raw.length > MAX_CONTEXT_REFS) {
      errors.push({ path: 'context_refs', reason: 'invalid' });
    } else if (!raw.every((item) => isUuid(item))) {
      errors.push({ path: 'context_refs', reason: 'invalid' });
    } else {
      contextRefs = [...new Set(raw as string[])];
    }
  }
  if (errors.length > 0 || typeof question !== 'string') {
    validationFailed(errors);
  }
  return {
    question: question as string,
    ...(contextRefs !== undefined ? { context_refs: contextRefs } : {}),
  };
}

// In-memory rate limiter: 10 asks per minute per principal (sliding window)
// and a per-tenant daily cap counted by UTC day. State lives for the life of
// the app instance; a restart resets both counters.
export interface AssistantRateLimiter {
  /** Records one ask and returns false when either limit is exceeded. */
  allow(principalId: string, tenantId: string): boolean;
}

export function createAssistantRateLimiter(options: {
  readonly dailyCap: number;
  readonly perMinute?: number;
  readonly now?: () => Date;
}): AssistantRateLimiter {
  const perMinute = options.perMinute ?? ASSISTANT_PER_MINUTE;
  const now = options.now ?? (() => new Date());
  const minuteHits = new Map<string, number[]>();
  const dayCounts = new Map<string, { day: string; count: number }>();

  return {
    allow(principalId, tenantId) {
      const at = now().getTime();
      const windowStart = at - 60_000;
      const hits = (minuteHits.get(principalId) ?? []).filter((t) => t > windowStart);
      if (hits.length >= perMinute) {
        minuteHits.set(principalId, hits);
        return false;
      }
      hits.push(at);
      minuteHits.set(principalId, hits);

      const day = new Date(at).toISOString().slice(0, 10);
      const entry = dayCounts.get(tenantId);
      const count = entry !== undefined && entry.day === day ? entry.count : 0;
      if (count >= options.dailyCap) {
        dayCounts.set(tenantId, { day, count });
        return false;
      }
      dayCounts.set(tenantId, { day, count: count + 1 });
      return true;
    },
  };
}

// Lowercase alphanumeric words of length >= 3 minus the stopword list, first
// 8 unique words in question order.
// Record types a question names, such as "which deals are open" (deal).
// Questions about a whole kind of record match no field value, so the newest
// records of the named type are retrieved as well.
const TYPE_WORDS: Record<string, (typeof ASSISTANT_TYPE_KEYS)[number]> = {
  activities: 'activity',
  activity: 'activity',
  calls: 'activity',
  meetings: 'activity',
  campaign: 'campaign',
  campaigns: 'campaign',
  companies: 'company',
  company: 'company',
  clients: 'company',
  contact: 'contact',
  contacts: 'contact',
  customers: 'contact',
  people: 'contact',
  person: 'contact',
  deal: 'deal',
  deals: 'deal',
  opportunities: 'deal',
  lead: 'lead',
  leads: 'lead',
  segment: 'segment',
  segments: 'segment',
};

export function namedTypeKeys(question: string): string[] {
  const keys = new Set<string>();
  for (const raw of question.toLowerCase().split(/[^a-z0-9]+/)) {
    const key = TYPE_WORDS[raw];
    if (key !== undefined) keys.add(key);
  }
  return [...keys].sort();
}

export function extractQuestionWords(question: string): string[] {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const raw of question.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    words.push(raw);
    if (words.length >= MAX_QUESTION_WORDS) break;
  }
  return words;
}

export interface RetrievedRecord {
  readonly id: string;
  readonly typeKey: string;
  /** Field names rendered into the prompt line, sorted. */
  readonly fields: readonly string[];
  /** One rendered line: "[<id>] <type> field=value; ...". */
  readonly line: string;
  readonly record: ObjectRecord;
}

function renderValue(value: unknown): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else if (value === null || value === undefined) text = 'null';
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  else text = JSON.stringify(value);
  return text.length > MAX_FIELD_CHARS ? text.slice(0, MAX_FIELD_CHARS) : text;
}

function renderRecord(record: ObjectRecord, typeKey: string): RetrievedRecord {
  const fields = Object.keys(record.data).sort();
  const parts = fields.map((field) => `${field}=${renderValue(record.data[field])}`);
  return {
    id: record.id,
    typeKey,
    fields,
    line: `[${record.id}] ${typeKey} ${parts.join('; ')}`,
    record,
  };
}

function byCreatedThenId(a: ObjectRecord, b: ObjectRecord): number {
  return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
}

// Deterministic retrieval: context_refs first (missing, archived or
// other-tenant ids come back null from the tenant-scoped get and are skipped),
// then up to 8 records per searched type key matching any question word in
// any searched field, capped at 30 records and a 6000 character block.
export async function retrieveContext(
  store: AssistantStore,
  tx: TenantTx,
  input: AssistantAskInput,
): Promise<RetrievedRecord[]> {
  const types = await store.objectTypes.listPublished(tx);
  const keyByTypeId = new Map(types.map((type) => [type.id, type.key]));
  const typeIdsByKey = new Map<string, string[]>();
  for (const type of types) {
    const list = typeIdsByKey.get(type.key) ?? [];
    list.push(type.id);
    typeIdsByKey.set(type.key, list);
  }

  const records: RetrievedRecord[] = [];
  const seen = new Set<string>();
  const push = (record: ObjectRecord): void => {
    if (seen.has(record.id) || records.length >= MAX_TOTAL_RECORDS) return;
    seen.add(record.id);
    records.push(renderRecord(record, keyByTypeId.get(record.type_id) ?? 'unknown'));
  };

  for (const ref of input.context_refs ?? []) {
    const record = await store.objects.get(tx, ref);
    if (record !== null) push(record);
  }

  for (const key of namedTypeKeys(input.question)) {
    const candidates: ObjectRecord[] = [];
    for (const typeId of typeIdsByKey.get(key) ?? []) {
      const page = await store.objects.list(tx, { type_id: typeId, limit: MAX_RECORDS_PER_TYPE });
      candidates.push(...page.items);
    }
    candidates.sort(byCreatedThenId);
    for (const record of candidates.slice(0, MAX_RECORDS_PER_TYPE)) push(record);
  }

  const words = extractQuestionWords(input.question);
  if (words.length > 0) {
    const clauses: FilterAst['clauses'] = [];
    for (const word of words) {
      for (const field of ASSISTANT_SEARCH_FIELDS) {
        clauses.push({ field, cmp: 'contains', value: word });
      }
    }
    const filter: FilterAst = { op: 'or', clauses };
    for (const key of ASSISTANT_TYPE_KEYS) {
      if (records.length >= MAX_TOTAL_RECORDS) break;
      const candidates: ObjectRecord[] = [];
      for (const typeId of typeIdsByKey.get(key) ?? []) {
        const page = await store.objects.list(tx, {
          type_id: typeId,
          filter,
          limit: MAX_RECORDS_PER_TYPE,
        });
        candidates.push(...page.items);
      }
      candidates.sort(byCreatedThenId);
      for (const record of candidates.slice(0, MAX_RECORDS_PER_TYPE)) {
        push(record);
      }
    }
  }

  // Whole block at most MAX_BLOCK_CHARS characters.
  let blockLength = 0;
  const kept: RetrievedRecord[] = [];
  for (const item of records) {
    const cost = item.line.length + (kept.length > 0 ? 1 : 0);
    if (blockLength + cost > MAX_BLOCK_CHARS) break;
    blockLength += cost;
    kept.push(item);
  }
  return kept.length === records.length ? records : kept;
}
