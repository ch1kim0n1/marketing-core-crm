// M8 staging smoke: the web service and the sign-in era API, checked from inside the private
// network. Run in the api container: node scripts/staging-smoke-web.mjs
// Needs OIDC_ISSUER, OIDC_AUDIENCE (first value used) and PORT from the service env.
// Makes no model call. Creates one workspace for a throwaway identity.
import { randomUUID } from 'node:crypto';

const web = process.env.WEB_INTERNAL_URL ?? 'http://web.railway.internal:8080';
const issuer = process.env.OIDC_ISSUER;
const audience = (process.env.OIDC_AUDIENCE ?? '').split(',')[0].trim();
const step = (name, data = {}) => console.log(JSON.stringify({ step: name, ...data }));
const fail = (name, data) => {
  console.log(JSON.stringify({ step: name, ok: false, ...data }));
  process.exit(1);
};

// 1. The web app is up and serves its pages.
const health = await fetch(`${web}/healthz`).catch((e) => ({ ok: false, status: String(e) }));
if (!health.ok) fail('web_health', { status: health.status });
step('web_health', { ok: true });

const login = await fetch(`${web}/login`);
const html = await login.text();
if (!login.ok || !html.includes('Sign in')) fail('web_login_page', { status: login.status });
step('web_login_page', { ok: true, bytes: html.length });

// 2. The proxy reaches the API: no token means 401 from the API, not a web error page.
const anon = await fetch(`${web}/v1/workspaces`);
const anonBody = await anon.json().catch(() => ({}));
if (anon.status !== 401 || anonBody?.error?.code !== 'UNAUTHENTICATED') {
  fail('web_proxy_to_api', { status: anon.status, body: anonBody });
}
step('web_proxy_to_api', { ok: true, status: anon.status });

// 3. A new person: token from the issuer, create a workspace through the web proxy, use it.
const sub = `smoke-${randomUUID().slice(0, 8)}`;
const tokenRes = await fetch(`${issuer}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'client_credentials', client_id: sub, client_secret: 'smoke', scope: audience, audience }),
});
const token = (await tokenRes.json()).access_token;
if (!token) fail('token', { status: tokenRes.status });
const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

const before = await (await fetch(`${web}/v1/workspaces`, { headers: auth })).json();
if (!Array.isArray(before.data) || before.data.length !== 0) fail('workspaces_empty', { body: before });
step('workspaces_empty', { ok: true });

const created = await fetch(`${web}/v1/workspaces`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Smoke Workspace' }) });
const createdBody = await created.json();
if (created.status !== 201 || !createdBody.data?.id) fail('workspace_create', { status: created.status, body: createdBody });
const ws = createdBody.data.id;
step('workspace_create', { ok: true });

const wsHeaders = { ...auth, 'x-workspace-id': ws };
const types = await (await fetch(`${web}/v1/object-types?status=published`, { headers: wsHeaders })).json();
const keys = (types.data ?? []).map((t) => t.key);
for (const k of ['contact', 'company', 'deal', 'campaign']) if (!keys.includes(k)) fail('workspace_types', { missing: k });
step('workspace_types', { ok: true, types: keys.length });

const prefs = await (await fetch(`${web}/v1/me/preferences`, { headers: wsHeaders })).json();
if (prefs.data?.tour_seen_at !== null) fail('tour_fresh', { prefs });
step('tour_fresh', { ok: true });

const list = await (await fetch(`${web}/v1/workspaces`, { headers: auth })).json();
if (list.data?.length !== 1 || list.data[0].id !== ws) fail('workspaces_list', { body: list });
step('workspaces_list', { ok: true });

// Another identity must not reach it.
const t2 = await (await fetch(`${issuer}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'client_credentials', client_id: `${sub}-other`, client_secret: 'smoke', scope: audience, audience }),
})).json();
const denied = await fetch(`${web}/v1/object-types`, { headers: { authorization: `Bearer ${t2.access_token}`, 'x-workspace-id': ws } });
if (denied.status !== 403) fail('isolation', { status: denied.status });
step('isolation', { ok: true });
console.log(JSON.stringify({ step: 'done', ok: true }));
