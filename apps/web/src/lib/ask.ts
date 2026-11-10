import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey } from './api.ts';
import { apiError } from './screens/errors.ts';

export type Schema = components['schemas'];
export type AssistantAnswer = Schema['AssistantAnswer'];
export type AssistantCitation = Schema['AssistantCitation'];

export const QUESTION_MAX_LENGTH = 1000;

export const EXAMPLE_QUESTIONS = ['Which deals are open?', 'Who works at Harbor Coffee?'] as const;

export async function askAssistant(question: string): Promise<AssistantAnswer> {
  const api = createApi();
  const result = await api.POST('/v1/assistant/ask', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: { question },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// The text shown for an abstained answer. The server sends a plain sentence
// for no_evidence; the rate and availability reasons have fixed wording so the
// user always sees the same message.
export function answerText(answer: AssistantAnswer): string {
  if (!answer.abstained) return answer.answer;
  switch (answer.abstain_reason) {
    case 'model_unavailable':
      return 'The assistant is not available right now.';
    case 'rate_limited':
      return 'You have asked a lot of questions. Try again in a minute.';
    default: {
      const sentence = answer.answer.trim();
      return sentence || 'I could not find an answer in the records you can see.';
    }
  }
}

// The snippet is the rendered record line "[id] type field=value; ...". The
// title is the first useful value in it, in a stable priority order.
const TITLE_FIELDS = ['name', 'title', 'domain', 'email'];

export function citationTitle(citation: AssistantCitation): string {
  const snippet = citation.snippet ?? '';
  const pairs = [...snippet.matchAll(/([a-z_][a-z0-9_]*)=([^;]+)/g)];
  for (const field of TITLE_FIELDS) {
    const hit = pairs.find((match) => match[1] === field);
    const value = hit?.[2]?.trim();
    if (value) return value;
  }
  const first = pairs[0]?.[2]?.trim();
  return first || citation.object_id;
}

// Plain words for the field names a person sees in a source list.
const FIELD_LABELS: Record<string, string> = {
  amount_minor: 'amount',
  expected_close: 'expected close',
  external_id: 'external ID',
  lifecycle_stage: 'stage',
  filter_ast: 'filter',
};

export function citationFieldsText(citation: AssistantCitation): string {
  const fields = citation.fields.filter((field) => field.length > 0);
  if (fields.length === 0) return 'record fields';
  return fields.map((field) => FIELD_LABELS[field] ?? field.replaceAll('_', ' ')).join(', ');
}
