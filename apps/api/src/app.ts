import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { identityKey } from '@bc/domain';
import { DomainError, type TenantContext } from '@bc/contracts';
import {
  ApiHttpError,
  errorEnvelope,
  resolveRequestId,
  sendDomainError,
  successEnvelope,
} from './envelope.ts';
import { createApiKeyAuthState, verifyApiKeyToken } from './api-key-auth.ts';
import { registerAgentRoutes } from './agent-routes.ts';
import { registerAiSettingsRoutes } from './ai-settings.ts';
import { registerApiKeyRoutes } from './api-keys.ts';
import { registerAssistantRoutes } from './assistant/route.ts';
import { registerConnectorRoutes } from './connector-routes.ts';
import { registerCrmRoutes } from './crm.ts';
import { registerCustomFieldRoutes } from './custom-fields.ts';
import { registerDiagnosticsRoutes } from './diagnostics-routes.ts';
import { registerExportRoutes } from './exports/route.ts';
import { registerHistoryRoutes } from './history.ts';
import { registerImportRoutes } from './imports.ts';
import { registerInvitationAcceptRoute, registerInvitationRoutes } from './invitations.ts';
import { registerMemberRoutes } from './members.ts';
import { registerModelKeyRoutes } from './model-key.ts';
import { registerPlaybookRoutes } from './playbook-routes.ts';
import { registerSetupRoutes } from './setup-routes.ts';
import { registerDataRoutes, type ApiDeps } from './routes.ts';
import { registerPreferencesRoutes } from './preferences.ts';
import { registerRecoveryRoutes } from './recovery.ts';
import { registerWebhookRoutes } from './webhooks.ts';
import { registerWorkspaceLifecycleRoutes } from './workspace-lifecycle.ts';
import { registerWorkspaceRoutes } from './workspace.ts';
import { registerWorkspaceListRoutes } from './workspaces.ts';
import { isUuid, WORKSPACE_HEADER } from './tenancy.ts';

declare module 'fastify' {
  interface FastifyRequest {
    bcRequestId: string;
    bcTenant: TenantContext | null;
  }
}

export interface BuildAppOptions {
  readonly logger?: boolean;
  /** Optional destination for log lines; tests use it to assert no secrets leak. */
  readonly logStream?: NodeJS.WritableStream;
}

export function buildApp(deps: ApiDeps, options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger:
      options.logger === true
        ? {
            // Credentials must never reach log output: the authorization
            // header carries OIDC tokens and bck_ API keys (contract v12
            // section 5), req.body.token is the invitation link token on
            // POST /v1/invitations/accept (contract v13 section 3), and
            // req.body.code plus req.body.state are the OAuth code and state
            // on POST /v1/connectors/callback (contract v15).
            redact: {
              paths: [
                'req.headers.authorization',
                'req.body.token',
                'req.body.code',
                'req.body.state',
              ],
              censor: '[redacted]',
            },
            ...(options.logStream !== undefined ? { stream: options.logStream } : {}),
          }
        : false,
  });
  const apiKeyAuth = createApiKeyAuthState();

  app.decorateRequest('bcRequestId', '');
  app.decorateRequest('bcTenant', null);

  app.addHook('onRequest', async (request) => {
    request.bcRequestId = resolveRequestId(request);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-request-id', request.bcRequestId);
    return payload;
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    const requestId = request.bcRequestId !== '' ? request.bcRequestId : resolveRequestId(request);
    reply.header('x-request-id', requestId);
    if (error instanceof DomainError) {
      return sendDomainError(reply, requestId, error);
    }
    if (error instanceof ApiHttpError) {
      return reply
        .status(error.statusCode)
        .send(errorEnvelope(error.code, error.message, requestId, error.details));
    }
    const statusCode = (error as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      const code =
        statusCode === 404
          ? 'NOT_FOUND'
          : statusCode === 413
            ? 'UPLOAD_TOO_LARGE'
            : 'VALIDATION_ERROR';
      const message = error instanceof Error ? error.message : 'Invalid request';
      return reply.status(statusCode).send(errorEnvelope(code, message, requestId));
    }
    app.log.error(error);
    return reply
      .status(500)
      .send(errorEnvelope('INTERNAL_ERROR', 'Internal server error', requestId));
  });

  app.setNotFoundHandler((request, reply) => {
    const requestId = request.bcRequestId !== '' ? request.bcRequestId : resolveRequestId(request);
    reply.header('x-request-id', requestId);
    return reply.status(404).send(errorEnvelope('NOT_FOUND', 'Route not found', requestId));
  });

  app.get('/health', async (request, reply) =>
    reply.send(successEnvelope({ status: 'ok' }, request.bcRequestId)),
  );

  // Token only, no workspace header: a person with no workspace yet must be able to create one,
  // and invitation accept names the workspace through the token itself.
  app.register(
    async (account) => {
      registerWorkspaceListRoutes(account, deps);
      registerInvitationAcceptRoute(account, deps);
    },
    { prefix: '/v1' },
  );

  app.register(
    async (v1) => {
      v1.addHook('preHandler', async (request: FastifyRequest) => {
        const authHeader = request.headers.authorization;
        const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
        const token =
          typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice('Bearer '.length) : null;
        if (token === null || token.length === 0) {
          throw new DomainError('UNAUTHENTICATED', 'Missing bearer token');
        }

        const workspaceRaw = request.headers[WORKSPACE_HEADER];
        const workspaceValue = Array.isArray(workspaceRaw) ? workspaceRaw[0] : workspaceRaw;

        // Customer API keys (contract v12 section 5): bck_ tokens resolve the
        // tenant through the cross-tenant directory; X-Workspace-ID is optional
        // and must match the key's workspace when sent.
        if (token.startsWith('bck_')) {
          request.bcTenant = await verifyApiKeyToken(
            deps,
            apiKeyAuth,
            token,
            workspaceValue,
            request.bcRequestId,
            (error) => {
              app.log.warn(
                {
                  request_id: request.bcRequestId,
                  error: error instanceof Error ? error.name : 'unknown',
                },
                'api key last_used_at update failed',
              );
            },
          );
          return;
        }

        let identity;
        try {
          identity = await deps.verifier.verify(token);
        } catch {
          throw new DomainError('UNAUTHENTICATED', 'Invalid bearer token');
        }
        const principalKey = identityKey(identity.issuer, identity.subject);

        if (!isUuid(workspaceValue)) {
          throw new DomainError('VALIDATION_ERROR', 'X-Workspace-ID header is required', [
            { path: 'X-Workspace-ID', reason: 'required' },
          ]);
        }
        const membership = await deps.tenants.resolve(principalKey, workspaceValue);
        if (membership === null || membership.tenantId !== workspaceValue) {
          throw new DomainError('FORBIDDEN', 'No active membership for this workspace');
        }
        request.bcTenant = {
          tenantId: membership.tenantId,
          principalId: membership.principalId,
          requestId: request.bcRequestId,
          capabilities: new Set(membership.capabilities),
        };
      });

      registerDataRoutes(v1, deps);
      registerHistoryRoutes(v1, deps);
      registerCustomFieldRoutes(v1, deps);
      registerApiKeyRoutes(v1, deps);
      registerWebhookRoutes(v1, deps);
      registerModelKeyRoutes(v1, deps);
      registerImportRoutes(v1, deps);
      registerCrmRoutes(v1, deps);
      registerAssistantRoutes(v1, deps);
      registerExportRoutes(v1, deps);
      registerWorkspaceRoutes(v1, deps);
      registerMemberRoutes(v1, deps);
      registerInvitationRoutes(v1, deps);
      registerWorkspaceLifecycleRoutes(v1, deps);
      registerAiSettingsRoutes(v1, deps);
      registerAgentRoutes(v1, deps);
      registerConnectorRoutes(v1, deps);
      registerDiagnosticsRoutes(v1, deps);
      registerPlaybookRoutes(v1, deps);
      registerSetupRoutes(v1, deps);
      registerPreferencesRoutes(v1, deps);
      registerRecoveryRoutes(v1, deps);
    },
    { prefix: '/v1' },
  );

  return app;
}
