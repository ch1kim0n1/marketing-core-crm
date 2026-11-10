// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { server } from '../src/mocks/node.ts';
import { resetAuthMockState } from '../src/mocks/handlers-auth.ts';

const BASE = 'http://localhost';

function jwtWithSub(sub: string): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ sub })}.sig`;
}

function authHeaders(sub = 'person-1') {
  return { authorization: `Bearer ${jwtWithSub(sub)}`, 'content-type': 'application/json' };
}

async function createWorkspace(name: string, sub = 'person-1'): Promise<Response> {
  return fetch(`${BASE}/v1/workspaces`, {
    method: 'POST',
    headers: authHeaders(sub),
    body: JSON.stringify({ name }),
  });
}

beforeAll(() => server.listen());
afterAll(() => server.close());
afterEach(() => resetAuthMockState());

describe('mock workspaces API', () => {
  it('lists an empty set, then created workspaces', async () => {
    const empty = await fetch(`${BASE}/v1/workspaces`, { headers: authHeaders() });
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { data: unknown[] }).data).toEqual([]);

    const created = await createWorkspace('Acme Ops');
    expect(created.status).toBe(201);
    const body = (await created.json()) as { data: { id: string; name: string; created_at: string } };
    expect(body.data.name).toBe('Acme Ops');
    expect(body.data.id).toBeTruthy();

    const list = await fetch(`${BASE}/v1/workspaces`, { headers: authHeaders() });
    const listBody = (await list.json()) as { data: { name: string }[] };
    expect(listBody.data.map((item) => item.name)).toEqual(['Acme Ops']);
  });

  it('keeps separate lists per token subject', async () => {
    await createWorkspace('First Person', 'person-a');
    const other = await fetch(`${BASE}/v1/workspaces`, { headers: authHeaders('person-b') });
    expect(((await other.json()) as { data: unknown[] }).data).toEqual([]);
  });

  it('validates the name length', async () => {
    expect((await createWorkspace('')).status).toBe(400);
    expect((await createWorkspace('x'.repeat(81))).status).toBe(400);
    expect((await createWorkspace('x'.repeat(80))).status).toBe(201);
  });

  it('enforces the three workspace limit with a plain FORBIDDEN message', async () => {
    await createWorkspace('One');
    await createWorkspace('Two');
    await createWorkspace('Three');
    const fourth = await createWorkspace('Four');
    expect(fourth.status).toBe(403);
    const body = (await fourth.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toContain('3');
  });
});
