import type { FastifyInstance } from 'fastify';

import type { PreferencesPatch } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { tenantContext, type ApiDeps } from './routes.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// GET and PATCH /v1/me/preferences (contract v10). A person's own interface settings: whether
// the first-run tour was seen, theme and text size. Always the caller's own row; the principal
// id comes from the verified context. Needs workspace membership only, no extra capability.
// These are UI settings, not business data, so they are not written to the audit log.

const THEMES = ['light', 'dark'];
const TEXT_SIZES = ['normal', 'large', 'xlarge'];

export function parsePreferencesPatch(body: unknown): PreferencesPatch {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: ErrorDetail[] = [];
  const patch: PreferencesPatch = {};
  for (const key of Object.keys(body)) {
    if (key !== 'tour_seen' && key !== 'theme' && key !== 'text_size') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  if ('tour_seen' in body) {
    if (typeof body.tour_seen === 'boolean') patch.tour_seen = body.tour_seen;
    else errors.push({ path: 'tour_seen', reason: 'invalid' });
  }
  if ('theme' in body) {
    if (body.theme === null || (typeof body.theme === 'string' && THEMES.includes(body.theme))) {
      patch.theme = body.theme as PreferencesPatch['theme'];
    } else errors.push({ path: 'theme', reason: 'invalid' });
  }
  if ('text_size' in body) {
    if (body.text_size === null || (typeof body.text_size === 'string' && TEXT_SIZES.includes(body.text_size))) {
      patch.text_size = body.text_size as PreferencesPatch['text_size'];
    } else errors.push({ path: 'text_size', reason: 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return patch;
}

export function registerPreferencesRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.preferences;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Preferences are unavailable');
  };

  app.get('/me/preferences', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    const data = await deps.uow.withTenant(ctx, (tx) => store.get(tx, ctx.principalId));
    return reply.send(successEnvelope(data, ctx.requestId));
  });

  app.patch('/me/preferences', async (request, reply) => {
    const ctx = tenantContext(request);
    const patch = parsePreferencesPatch(request.body);
    if (store === undefined) return unavailable();
    const data = await deps.uow.withTenant(ctx, (tx) => store.update(tx, ctx.principalId, patch));
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}
