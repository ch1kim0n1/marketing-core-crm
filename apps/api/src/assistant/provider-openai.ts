import type { AssistantModel, AssistantModelOutput } from './model.ts';

// OpenAI Responses API provider. One POST per ask with strict JSON schema
// output (answer, cited_ids, insufficient). No SDK dependency: plain fetch
// with a 20 second timeout. MODEL_NAME picks the model, MODEL_API_KEY the
// credential; both come from env in main.ts.

const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_TIMEOUT_MS = 20_000;

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'cited_ids', 'insufficient'],
  properties: {
    answer: { type: 'string' },
    cited_ids: { type: 'array', items: { type: 'string' } },
    insufficient: { type: 'boolean' },
  },
} as const;

export class AssistantProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantProviderError';
  }
}

function responseRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new AssistantProviderError('Model response was not a JSON object');
  }
  return payload as Record<string, unknown>;
}

function extractOutputText(record: Record<string, unknown>): string {
  if (typeof record.output_text === 'string') return record.output_text;
  const output = record.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') return text;
      }
    }
  }
  throw new AssistantProviderError('Model response had no text output');
}

function extractUsage(record: Record<string, unknown>): AssistantModelOutput['usage'] {
  const usage = record.usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const u = usage as { input_tokens?: unknown; output_tokens?: unknown };
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : undefined;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : undefined;
  if (input === undefined && output === undefined) return undefined;
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
  };
}

function parseModelJson(text: string, usage: AssistantModelOutput['usage']): AssistantModelOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AssistantProviderError('Model response was not valid JSON');
  }
  const record = responseRecord(parsed);
  const citedRaw = record.cited_ids;
  return {
    answer: typeof record.answer === 'string' ? record.answer : '',
    cited_ids: Array.isArray(citedRaw)
      ? citedRaw.filter((id): id is string => typeof id === 'string')
      : [],
    insufficient: record.insufficient === true,
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function createOpenAiAssistantModel(options: {
  readonly apiKey: string;
  readonly model: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): AssistantModel {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    async complete(input) {
      const response = await fetchImpl(RESPONSES_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: options.model,
          instructions: input.system,
          input: input.user,
          text: {
            format: {
              type: 'json_schema',
              name: 'assistant_answer',
              strict: true,
              schema: OUTPUT_SCHEMA,
            },
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new AssistantProviderError(`Model request failed with status ${response.status}`);
      }
      const payload: unknown = await response.json();
      const record = responseRecord(payload);
      return parseModelJson(extractOutputText(record), extractUsage(record));
    },
  };
}
