import type { AssistantModel, AssistantModelOutput, AssistantPlanOutput } from './model.ts';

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

// M11b plan output: the four governed step types only. OpenAI strict mode forbids free-form objects
// (every object needs additionalProperties false and all keys required), so record fields travel as a
// list of {field, value} pairs and parsePlanJson turns them back into the data and patch objects the
// rest of the API expects.
const FIELD_LIST = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['field', 'value'],
    properties: {
      field: { type: 'string' },
      value: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
    },
  },
} as const;

export const PLAN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'steps'],
  properties: {
    title: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'type_key', 'fields'],
            properties: {
              type: { type: 'string', enum: ['object.create'] },
              type_key: { type: 'string', enum: ['contact', 'company', 'deal', 'lead', 'campaign'] },
              fields: FIELD_LIST,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'object_id', 'fields', 'expected_version'],
            properties: {
              type: { type: 'string', enum: ['object.update'] },
              object_id: { type: 'string' },
              fields: FIELD_LIST,
              expected_version: { type: 'integer' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'object_id', 'to_stage', 'expected_version'],
            properties: {
              type: { type: 'string', enum: ['deal.move_stage'] },
              object_id: { type: 'string' },
              to_stage: { type: 'string' },
              expected_version: { type: 'integer' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'relation_type_key', 'source_id', 'target_id'],
            properties: {
              type: { type: 'string', enum: ['relation.create'] },
              relation_type_key: { type: 'string' },
              source_id: { type: 'string' },
              target_id: { type: 'string' },
            },
          },
        ],
      },
    },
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

function parsePlanJson(text: string): AssistantPlanOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AssistantProviderError('Model response was not valid JSON');
  }
  const record = responseRecord(parsed);
  return {
    title: typeof record.title === 'string' ? record.title : '',
    steps: Array.isArray(record.steps) ? record.steps.map(fieldsToObject) : record.steps,
  };
}

// {fields: [{field, value}]} -> data (create) or patch (update). A repeated field keeps its last value;
// anything that is not a list of pairs is left alone so step validation rejects it with its own message.
function fieldsToObject(step: unknown): unknown {
  if (typeof step !== 'object' || step === null || Array.isArray(step)) return step;
  const { fields, ...rest } = step as Record<string, unknown>;
  if (!Array.isArray(fields)) return step;
  const values: Record<string, unknown> = {};
  for (const pair of fields) {
    if (typeof pair !== 'object' || pair === null) return step;
    const { field, value } = pair as { field?: unknown; value?: unknown };
    if (typeof field !== 'string') return step;
    values[field] = value;
  }
  return rest.type === 'object.create' ? { ...rest, data: values } : { ...rest, patch: values };
}

export function createOpenAiAssistantModel(options: {
  readonly apiKey: string;
  readonly model: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): AssistantModel {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function call(input: { system: string; user: string }, schemaName: string, schema: unknown) {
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
            name: schemaName,
            strict: true,
            schema,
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
    return { text: extractOutputText(record), usage: extractUsage(record) };
  }

  return {
    async complete(input) {
      const { text, usage } = await call(input, 'assistant_answer', OUTPUT_SCHEMA);
      return parseModelJson(text, usage);
    },
    async plan(input) {
      const { text } = await call(input, 'assistant_plan', PLAN_OUTPUT_SCHEMA);
      return parsePlanJson(text);
    },
  };
}
