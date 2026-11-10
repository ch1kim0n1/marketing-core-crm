import type { FastifyInstance, FastifyRequest } from 'fastify';

import { identityKey } from '@bc/domain';
import { DomainError } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import type { ApiDeps } from './routes.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// GET and POST /v1/workspaces (contract v11). These routes sit outside the tenant context: the
// caller proves who they are with the bearer token only, and has no workspace yet on first login.
// The list comes from the private directory for the verified identity, so a person only ever
// sees workspaces they belong to. A person can own at most MAX_WORKSPACES; the new workspace is
// created with that person as owner in one transaction (WorkspaceProvisioner).

export const MAX_WORKSPACES = 3;
const NAME_MAX = 80;

export function parseWorkspaceCreate(body: unknown): { name: string } {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'name') errors.push({ path: key, reason: 'unexpected_field' });
  }
  const raw = body.name;
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || [...name].length < 1 || [...name].length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    errors.push({ path: 'name', reason: raw === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { name };
}

export function registerWorkspaceListRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const identityOf = async (request: FastifyRequest): Promise<string> => {
    const header = request.headers.authorization;
    const raw = Array.isArray(header) ? header[0] : header;
    const token = typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice('Bearer '.length) : '';
    if (token.length === 0) throw new DomainError('UNAUTHENTICATED', 'Missing bearer token');
    try {
      const identity = await deps.verifier.verify(token);
      return identityKey(identity.issuer, identity.subject);
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Invalid bearer token');
    }
  };
  const need = () => {
    const listIds = deps.tenants.listWorkspaceIds;
    const provisioner = deps.workspaces;
    if (listIds === undefined || provisioner === undefined) {
      throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Workspaces are unavailable');
    }
    return { listIds: listIds.bind(deps.tenants), provisioner };
  };

  app.get('/workspaces', async (request, reply) => {
    const key = await identityOf(request);
    const { listIds, provisioner } = need();
    const records = await provisioner.describe(await listIds(key));
    return reply.send(successEnvelope(records, request.bcRequestId));
  });

  app.post('/workspaces', async (request, reply) => {
    const key = await identityOf(request);
    const { name } = parseWorkspaceCreate(request.body);
    const { listIds, provisioner } = need();
    const existing = await listIds(key);
    if (existing.length >= MAX_WORKSPACES) {
      throw new DomainError('FORBIDDEN', `You can own up to ${MAX_WORKSPACES} workspaces`);
    }
    const created = await provisioner.create(key, name);
    return reply.status(201).send(successEnvelope(created, request.bcRequestId));
  });
}
