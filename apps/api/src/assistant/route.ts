import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { DomainError, type StoredResponse, type TenantContext, type WorkspaceModelSettings } from '@bc/contracts';
import { openSecret } from '@bc/domain/secrets';

import { ApiHttpError, successEnvelope } from '../envelope.ts';
import { buildIdempotencyKey } from '../idempotency.ts';
import {
  requireCapability,
  requireIdempotencyKey,
  tenantContext,
  type ApiDeps,
} from '../routes.ts';
import { parseAgentSteps, parseAssistantPlanRequest } from '../agent/steps.ts';
import { proposeAgentPlan } from '../agent/plan-service.ts';
import type { ApiAssistantAnswer, ApiAssistantCitation } from '../types.ts';
import type { AssistantConfig, AssistantModel, AssistantModelOutput } from './model.ts';
import { buildAssistantPlanPrompt, buildAssistantPrompt } from './prompt.ts';
import { AssistantProviderError } from './provider-openai.ts';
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
  | {
      readonly records: readonly RetrievedRecord[];
      readonly modelSettings: (WorkspaceModelSettings & { key_sealed: string }) | null;
    };

const DEFAULT_MODEL_NAME = 'gpt-4.1-mini';

// BYOK (contract v12 section 7): a workspace model key wins over the server
// provider for this request. The sealed key opens with the tenant id and the
// model_key purpose; the plaintext never leaves this function. Any failure
// yields null so the ask abstains with model_unavailable.
function workspaceAskModel(
  deps: ApiDeps,
  config: AssistantConfig | undefined,
  ctx: TenantContext,
  settings: WorkspaceModelSettings & { key_sealed: string },
): AssistantModel | null {
  const secretKey = deps.secretKey;
  const factory = deps.modelForKey;
  if (secretKey === undefined || secretKey === null || factory === undefined) {
    return null;
  }
  try {
    const apiKey = openSecret(secretKey, ctx.tenantId, 'model_key', settings.key_sealed);
    return factory(apiKey, settings.model ?? config?.modelName ?? DEFAULT_MODEL_NAME);
  } catch {
    return null;
  }
}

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
      // M11a: an admin can turn AI off for the whole workspace. The check
      // runs before retrieval, rate limiting and any model call so nothing
      // leaves the process (contract v13 section 6).
      if (deps.aiSettings !== undefined) {
        const ai = await deps.aiSettings.getAi(tx);
        if (!ai.ai_enabled) {
          throw new DomainError('AI_DISABLED', 'AI is turned off for this workspace.');
        }
      }
      const existing = await deps.idempotency.lookup(tx, key);
      if (existing !== null) return { replay: existing };
      if (!limiter.allow(ctx.principalId, ctx.tenantId)) return { limited: true };
      const records = await retrieveContext(
        { objects: deps.objects, objectTypes: deps.objectTypes },
        tx,
        input,
      );
      const modelSettings =
        deps.workspaceSettings === undefined ? null : await deps.workspaceSettings.getModel(tx);
      return { records, modelSettings };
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
    } else {
      const prompt = buildAssistantPrompt({ question: input.question, records: phaseOne.records });
      let requestModel = model;
      if (phaseOne.modelSettings !== null) {
        requestModel = workspaceAskModel(deps, config, ctx, phaseOne.modelSettings);
        if (requestModel === null) {
          app.log.warn(
            { request_id: ctx.requestId, route: '/v1/assistant/ask' },
            'workspace model key could not be opened',
          );
        }
      }
      if (requestModel === null) {
        answer = abstainAnswer('model_unavailable', queriedAt);
      } else {
        try {
          modelOutput = await requestModel.complete(prompt);
        } catch (error) {
          // A rejected key, a timeout or a bad reply from the provider is not a fault of this request:
          // abstain as when no model is set up, and say nothing about the provider's reply.
          if (!(error instanceof AssistantProviderError)) throw error;
          modelOutput = null;
        }
        if (modelOutput === null) {
          answer = abstainAnswer('model_unavailable', queriedAt);
        } else {
          const verdict = validateAssistantOutput(modelOutput, phaseOne.records);
          answer = verdict.abstained ? abstainAnswer('no_evidence', queriedAt) : answered(verdict, queriedAt);
        }
      }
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

  // POST /v1/assistant/plan (M11b, contract v14). Same gates as ask: agent:plan
  // capability, AI switch, shared rate limiter, tenant-scoped retrieval and
  // the BYOK model path. The model only drafts; compiled code validates the
  // steps like a direct proposal and the plan waits for approval unless a
  // delegation rule auto-runs it.
  app.post('/assistant/plan', async (request, reply) => {
    const startedAt = Date.now();
    const ctx = tenantContext(request);
    const input = parseAssistantPlanRequest(request.body);
    const idemKey = requireIdempotencyKey(request);
    const key = buildIdempotencyKey({
      principalId: ctx.principalId,
      operation: 'assistantPlan',
      key: idemKey,
      payload: { params: request.params, body: request.body ?? null },
    });

    type PlanPhaseOne =
      | { readonly replay: StoredResponse }
      | { readonly limited: true }
      | {
          readonly records: readonly RetrievedRecord[];
          readonly modelSettings: (WorkspaceModelSettings & { key_sealed: string }) | null;
        };

    const phaseOne = await deps.uow.withTenant(ctx, async (tx): Promise<PlanPhaseOne> => {
      requireCapability(deps, tx, ctx, 'agent:plan', 'assistant');
      if (deps.aiSettings !== undefined) {
        const ai = await deps.aiSettings.getAi(tx);
        if (!ai.ai_enabled) {
          throw new DomainError('AI_DISABLED', 'AI is turned off for this workspace.');
        }
      }
      const existing = await deps.idempotency.lookup(tx, key);
      if (existing !== null) return { replay: existing };
      if (!limiter.allow(ctx.principalId, ctx.tenantId)) return { limited: true };
      const records = await retrieveContext(
        { objects: deps.objects, objectTypes: deps.objectTypes },
        tx,
        { question: input.instruction },
      );
      const modelSettings =
        deps.workspaceSettings === undefined ? null : await deps.workspaceSettings.getModel(tx);
      return { records, modelSettings };
    });

    if ('replay' in phaseOne) {
      return reply.status(phaseOne.replay.status).send(phaseOne.replay.body);
    }
    if ('limited' in phaseOne) {
      throw new DomainError('RATE_LIMITED', 'Assistant request limit reached');
    }

    let requestModel = model;
    if (phaseOne.modelSettings !== null) {
      requestModel = workspaceAskModel(deps, config, ctx, phaseOne.modelSettings);
      if (requestModel === null) {
        app.log.warn(
          { request_id: ctx.requestId, route: '/v1/assistant/plan' },
          'workspace model key could not be opened',
        );
      }
    }
    if (requestModel === null || requestModel.plan === undefined) {
      throw new DomainError('NOT_CONFIGURED', 'Assistant plan generation is not configured.');
    }

    const prompt = buildAssistantPlanPrompt({
      instruction: input.instruction,
      records: phaseOne.records,
    });
    let output;
    try {
      output = await requestModel.plan(prompt);
    } catch (error) {
      // A provider failure (rejected request, timeout, bad reply) is not a server fault of ours.
      if (error instanceof AssistantProviderError) {
        throw new DomainError('NOT_CONFIGURED', 'The assistant could not be reached right now. Nothing was changed.');
      }
      throw error;
    }

    const titleLength = [...output.title].length;
    if (titleLength < 1 || titleLength > 120) {
      throw new ApiHttpError(422, 'VALIDATION_ERROR', 'The assistant returned an invalid plan.');
    }
    let steps;
    try {
      steps = parseAgentSteps(output.steps);
    } catch (error) {
      if (error instanceof DomainError) {
        throw new ApiHttpError(422, 'VALIDATION_ERROR', 'The assistant returned an invalid plan.', error.details);
      }
      throw error;
    }
    const retrieved = new Set(phaseOne.records.map((record) => record.id));
    const foreign = steps.some((step) => {
      if (step.type === 'object.update' || step.type === 'deal.move_stage') {
        return !retrieved.has(step.object_id);
      }
      if (step.type === 'relation.create') {
        return !retrieved.has(step.source_id) || !retrieved.has(step.target_id);
      }
      return false;
    });
    if (foreign) {
      throw new ApiHttpError(
        422,
        'VALIDATION_ERROR',
        'The assistant suggested a record it was not given.',
      );
    }

    app.log.info(
      {
        request_id: ctx.requestId,
        route: '/v1/assistant/plan',
        instruction_sha256: questionHashPrefix(input.instruction),
        records: phaseOne.records.length,
        steps: steps.length,
        latency_ms: Date.now() - startedAt,
      },
      'assistant plan',
    );

    const stored = await proposeAgentPlan(
      deps,
      ctx,
      { title: output.title, steps, source: 'assistant' },
      key,
    );
    return reply.status(stored.status).send(stored.body);
  });
}
