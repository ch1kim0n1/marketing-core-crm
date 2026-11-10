import { MAX_SNIPPET_CHARS, type RetrievedRecord } from './retrieve.ts';
import { ASSISTANT_ANSWER_MAX_CHARS } from './prompt.ts';
import type { AssistantModelOutput } from './model.ts';

// Step 4 of the assistant contract: compiled validation of the model output.
// Citations outside the retrieved set are dropped; insufficient, no surviving
// citation, an empty answer or an overlong answer all become an abstention
// with a fixed plain sentence.

export const ASSISTANT_ABSTAIN_ANSWER =
  'I could not find enough information in this workspace to answer that.';

export interface AssistantCitation {
  readonly object_id: string;
  readonly object_type: string;
  readonly fields: readonly string[];
  readonly snippet: string;
}

export type AssistantVerdict =
  | { readonly abstained: false; readonly answer: string; readonly citations: AssistantCitation[] }
  | { readonly abstained: true };

export function validateAssistantOutput(
  output: AssistantModelOutput,
  records: readonly RetrievedRecord[],
): AssistantVerdict {
  const byId = new Map(records.map((record) => [record.id, record]));
  const citedIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(output.cited_ids) ? output.cited_ids : []) {
    if (typeof raw !== 'string' || seen.has(raw) || !byId.has(raw)) continue;
    seen.add(raw);
    citedIds.push(raw);
  }

  const answer = typeof output.answer === 'string' ? output.answer.trim() : '';
  const abstain =
    output.insufficient === true ||
    citedIds.length === 0 ||
    answer.length === 0 ||
    answer.length > ASSISTANT_ANSWER_MAX_CHARS;
  if (abstain) return { abstained: true };

  const citations = citedIds.map((id) => {
    const record = byId.get(id) as RetrievedRecord;
    return {
      object_id: record.id,
      object_type: record.typeKey,
      fields: record.fields,
      snippet: record.line.slice(0, MAX_SNIPPET_CHARS),
    };
  });
  return { abstained: false, answer, citations };
}
