import { describe, expect, it } from 'vitest';

import { createOpenAiAssistantModel, PLAN_OUTPUT_SCHEMA } from '../../src/assistant/provider-openai.ts';

// OpenAI structured output in strict mode rejects a schema (HTTP 400) when any object lacks
// additionalProperties false or does not list every property as required, or is a free-form object.
// A live call on staging found this once; this walks the schema so it cannot come back.
function strictProblems(node: unknown, path = '$'): string[] {
  if (typeof node !== 'object' || node === null) return [];
  const problems: string[] = [];
  const record = node as Record<string, unknown>;
  if (record.type === 'object') {
    const properties = record.properties as Record<string, unknown> | undefined;
    if (properties === undefined) problems.push(`${path}: free-form object`);
    if (record.additionalProperties !== false) problems.push(`${path}: additionalProperties must be false`);
    const required = Array.isArray(record.required) ? (record.required as string[]) : [];
    for (const key of Object.keys(properties ?? {})) {
      if (!required.includes(key)) problems.push(`${path}.${key}: not listed as required`);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) value.forEach((item, i) => problems.push(...strictProblems(item, `${path}.${key}[${i}]`)));
    else problems.push(...strictProblems(value, `${path}.${key}`));
  }
  return problems;
}

describe('plan output schema', () => {
  it('follows the strict structured output rules', () => {
    expect(strictProblems(PLAN_OUTPUT_SCHEMA)).toEqual([]);
  });
});

function modelReturning(text: string) {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  return createOpenAiAssistantModel({ apiKey: 'sk-test-not-real', model: 'test-model', fetchImpl });
}

describe('plan reply conversion', () => {
  it('turns field lists into data and patch objects', async () => {
    const model = modelReturning(
      JSON.stringify({
        title: 'Rename and add',
        steps: [
          { type: 'object.update', object_id: 'a', fields: [{ field: 'name', value: 'New' }, { field: 'vip', value: true }], expected_version: 2 },
          { type: 'object.create', type_key: 'contact', fields: [{ field: 'email', value: 'x@example.test' }] },
          { type: 'deal.move_stage', object_id: 'b', to_stage: 'won', expected_version: 1 },
        ],
      }),
    );
    const out = await model.plan!({ system: 's', user: 'u' });
    expect(out.steps).toEqual([
      { type: 'object.update', object_id: 'a', patch: { name: 'New', vip: true }, expected_version: 2 },
      { type: 'object.create', type_key: 'contact', data: { email: 'x@example.test' } },
      { type: 'deal.move_stage', object_id: 'b', to_stage: 'won', expected_version: 1 },
    ]);
  });

  it('leaves malformed field lists alone so validation rejects them', async () => {
    const model = modelReturning(JSON.stringify({ title: 't', steps: [{ type: 'object.update', object_id: 'a', fields: 'nope', expected_version: 1 }] }));
    const out = await model.plan!({ system: 's', user: 'u' });
    expect(out.steps).toEqual([{ type: 'object.update', object_id: 'a', fields: 'nope', expected_version: 1 }]);
  });
});
