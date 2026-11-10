import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import type { StoredResponse } from '@bc/contracts';

import { successEnvelope } from '../envelope.ts';
import { buildIdempotencyKey } from '../idempotency.ts';
import {
  requireCapability,
  requireIdempotencyKey,
  tenantContext,
  type ApiDeps,
} from '../routes.ts';
import type { ApiAssistantAnswer, ApiAssistantCitation } from '../types.ts';
import type { AssistantModelOutput } from './model.ts';
import { buildAssistantPrompt } from './prompt.ts';
import {
  ASSISTANT_DEFAULT_DAILY_CAP,
  createAssistantRateLimiter,
  parseAssistantAsk,
  retrieveContext,
  type RetrievedRecord,
} from './retrieve.ts';
import {
  ASSISTANT_ABSTAIN_ANSWER,
  validateAssistantOutput,
  type AssistantVerdict,
} from './validate.ts';

// POST /v1/assistant/ask (assistant-export-members contract). Read-only and
// grounded: compiled code validates, rate limits, retrieves and validates the
// single model call. The model runs outside the tenant transaction so a slow
// provider never holds a database connection.

type AbstainReason = NonNullable<ApiAssistantAnswer['abstain_reason']>;

function abstainAnswer(reason: AbstainReason, queriedAt: string): ApiAssistantAnswer {
  return {
    answer: ASSISTANT_ABSTAIN_ANSWER,
    abstained: true,
    abstain_reason: reason,
    citations: [],
    queried_at: queriedAt,
  };
}

function answered(
  verdict: Extract<AssistantVerdict, { abstained: false }>,
  queriedAt: string,
): ApiAssistantAnswer {
  const citations: ApiAssistantCitation[] = verdict.citations.map((citation) => ({
    object_id: citation.object_id,
    object_type: citation.object_type,
    fields: [...citation.fields],
    snippet: citation.snippet,
  }));
  return {
    answer: verdict.answer,
    abstained: false,
    citations,
    queried_at: queriedAt,
  };
}

function questionHashPrefix(question: string): string {
  return createHash('sha256').update(question).digest('hex').slice(0, 12);
}

type PhaseOne =
  | { readonly replay: StoredResponse }
  | { readonly limited: true }
  | { readonly records: readonly RetrievedRecord[] };

export function registerAssistantRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const config = deps.assistant;
  const model = config?.model ?? null;
  const limiter = createAssistantRateLimiter({
    dailyCap: config?.dailyCap ?? ASSISTANT_DEFAULT_DAILY_CAP,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });

  app.post('/assistant/ask', async (request, reply) => {
    const startedAt = Date.now();
    const ctx = tenantContext(request);
    const input = parseAssistantAsk(request.body);
    const idemKey = requireIdempotencyKey(request);
    const key = buildIdempotencyKey({
      principalId: ctx.principalId,
      operation: 'askAssistant',
      key: idemKey,
      payload: { params: request.params, body: request.body ?? null },
    });

    const phaseOne = await deps.uow.withTenant(ctx, async (tx): Promise<PhaseOne> => {
      requireCapability(deps, tx, ctx, 'object:read', 'assistant');
      const existing = await deps.idempotency.lookup(tx, key);
      if (existing !== null) return { replay: existing };
      if (!limiter.allow(ctx.principalId, ctx.tenantId)) return { limited: true };
      const records = await retrieveContext(
        { objects: deps.objects, objectTypes: deps.objectTypes },
        tx,
        input,
      );
      return { records };
    });

    if ('replay' in phaseOne) {
      return reply.status(phaseOne.replay.status).send(phaseOne.replay.body);
    }

    const queriedAt = (deps.now?.() ?? new Date()).toISOString();
    let answer: ApiAssistantAnswer;
    let modelOutput: AssistantModelOutput | null = null;
    if ('limited' in phaseOne) {
      answer = abstainAnswer('rate_limited', queriedAt);
    } else if (phaseOne.records.length === 0) {
      answer = abstainAnswer('no_evidence', queriedAt);
    } else if (model === null) {
      answer = abstainAnswer('model_unavailable', queriedAt);
    } else {
      const prompt = buildAssistantPrompt({ question: input.question, records: phaseOne.records });
      modelOutput = await model.complete(prompt);
      const verdict = validateAssistantOutput(modelOutput, phaseOne.records);
      answer = verdict.abstained ? abstainAnswer('no_evidence', queriedAt) : answered(verdict, queriedAt);
    }

    app.log.info(
      {
        request_id: ctx.requestId,
        route: '/v1/assistant/ask',
        question_sha256: questionHashPrefix(input.question),
        records: 'records' in phaseOne ? phaseOne.records.length : 0,
        citations: answer.citations.length,
        abstained: answer.abstained,
        abstain_reason: answer.abstain_reason ?? null,
        input_tokens: modelOutput?.usage?.input_tokens ?? null,
        output_tokens: modelOutput?.usage?.output_tokens ?? null,
        latency_ms: Date.now() - startedAt,
      },
      'assistant ask',
    );

    const stored: StoredResponse = {
      status: 200,
      body: successEnvelope(answer, ctx.requestId),
    };
    await deps.uow.withTenant(ctx, async (tx) => {
      await deps.idempotency.save(tx, key, stored);
    });
    return reply.status(200).send(stored.body);
  });
}
