import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { call, createTestApp, TENANT_A, TENANT_B, type TestApp } from '../helpers.ts';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({});
});

afterEach(async () => {
  await ctx.app.close();
});

const mine = (token: string, workspace = TENANT_A) => ({ token, workspace });

describe('/v1/me/preferences', () => {
  it('reads all-null for a new person', async () => {
    const res = await call(ctx.app, { method: 'GET', path: '/v1/me/preferences', ...mine(ctx.tokens.alice) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ tour_seen_at: null, theme: null, text_size: null });
  });

  it('stamps the tour once, keeps the first time, and clears it for a replay', async () => {
    const first = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { tour_seen: true } });
    expect(first.statusCode).toBe(200);
    const stamp = first.json().data.tour_seen_at as string;
    expect(Number.isNaN(Date.parse(stamp))).toBe(false);
    const again = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { tour_seen: true } });
    expect(again.json().data.tour_seen_at).toBe(stamp);
    const cleared = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { tour_seen: false } });
    expect(cleared.json().data.tour_seen_at).toBeNull();
  });

  it('saves theme and text size, merges partial updates, and allows null to reset', async () => {
    await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { theme: 'dark', text_size: 'large' } });
    const merged = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { text_size: 'xlarge' } });
    expect(merged.json().data).toMatchObject({ theme: 'dark', text_size: 'xlarge' });
    const reset = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { theme: null } });
    expect(reset.json().data).toMatchObject({ theme: null, text_size: 'xlarge' });
  });

  it('rejects unknown fields and bad values with VALIDATION_ERROR', async () => {
    for (const body of [{ theme: 'purple' }, { text_size: 'huge' }, { tour_seen: 'yes' }, { principal_id: 'x' }, []]) {
      const res = await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('keeps people and workspaces apart', async () => {
    await call(ctx.app, { method: 'PATCH', path: '/v1/me/preferences', ...mine(ctx.tokens.alice), body: { theme: 'dark' } });
    const other = await call(ctx.app, { method: 'GET', path: '/v1/me/preferences', ...mine(ctx.tokens.bob, TENANT_B) });
    expect(other.statusCode).toBe(200);
    expect(other.json().data.theme).toBeNull();
    const denied = await call(ctx.app, { method: 'GET', path: '/v1/me/preferences', ...mine(ctx.tokens.alice, TENANT_B) });
    expect(denied.statusCode).toBe(403);
  });

  it('requires a token', async () => {
    const res = await call(ctx.app, { method: 'GET', path: '/v1/me/preferences', workspace: TENANT_A });
    expect(res.statusCode).toBe(401);
  });
});
