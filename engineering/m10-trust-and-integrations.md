# M10 trust and integrations

Status: built in M10 (contract v12). Covers record history, import lineage, the
object graph, custom fields, customer API keys, outgoing webhooks, HubSpot and
Pipedrive import presets, and the per-workspace model key (BYOK). The machine
readable contract is packages/contracts/openapi.json; the port interfaces are
the M10 section of packages/contracts/src/domain-ports.ts.

## What M10 adds

- History: every create, update, archive and restore writes one
  object_versions row in the same transaction as the change. GET
  /v1/objects/{id}/history returns the versions newest first with a per field
  diff (before and after values) against the next older stored version.
- Lineage: GET /v1/objects/{id}/lineage traces an imported object back to its
  file, row, mapping revision and the raw source value of every field, and
  flags fields changed since import. Records made by hand have source null.
- Graph: GET /v1/objects/{id}/graph?depth=1|2 walks relations breadth first
  and returns nodes with labels and edges with relation type keys.
- Custom fields: POST /v1/custom-fields adds one optional property (text,
  number, date, boolean or select) to a published object type and moves every
  object of that type to the new version. GET /v1/custom-fields?type= lists
  them. Values are validated by the same schema check as built in fields.
- API keys: workspace admins create read or write scoped keys. The secret is
  shown once at creation and stored only as a sha256 hash.
- Webhooks: workspace admins subscribe an HTTPS endpoint to object, relation,
  import and test events. A worker dispatcher signs each delivery and retries
  failures with backoff.
- Import presets: detected HubSpot and Pipedrive exports get a fixed mapping
  proposal (names joined, emails lowercased, ids to external_id) with no
  model call and no network access.
- BYOK: PUT /v1/workspace/model-key stores a workspace OpenAI key, sealed at
  rest. GET /v1/workspace/model-key reports only the source, provider, model
  and last four characters. Assistant calls prefer the workspace key when one
  exists.

## API surface

All routes live under /v1 and return the standard {data, meta} envelope.

- GET /v1/objects/{id}/history?limit=1..200, GET /v1/objects/{id}/lineage,
  GET /v1/objects/{id}/graph?depth=1|2: object:read.
- GET /v1/custom-fields?type=, POST /v1/custom-fields (Idempotency-Key
  required): object:read and schema:write.
- GET /v1/api-keys, POST /v1/api-keys, DELETE /v1/api-keys/{id}: workspace:admin,
  sign-in token only.
- GET /v1/webhooks, POST /v1/webhooks, PATCH /v1/webhooks/{id},
  DELETE /v1/webhooks/{id}, GET /v1/webhooks/{id}/deliveries?limit=1..100,
  POST /v1/webhooks/{id}/test: workspace:admin.
- GET /v1/workspace/model-key, PUT /v1/workspace/model-key,
  DELETE /v1/workspace/model-key: workspace:admin.

History, lineage and graph return 404 for objects of another tenant, the same
as GET /v1/objects/{id}.

## Security rules

### API keys

- Token format is bck_<key_id 16 lowercase hex>_<secret 43 base64url chars>.
  Only the sha256 of the secret is stored, in public.api_keys and mirrored to
  auth_private.api_key_directory for the resolver role.
- Scope read allows only object:read and audit:read. Scope write adds the
  normal object, relation, import, schema and agent capabilities of the
  creating principal. No API key can use workspace:admin, so keys can never
  manage keys, webhooks or the model key.
- X-Workspace-ID is optional for key calls; when sent it must equal the key's
  workspace or the request is 403. Unknown, revoked or mismatched secrets are
  401. The limit is 120 requests per minute per key (429 RATE_LIMITED).
- The secret is returned once in the POST response. It is never stored in
  idempotency rows, never returned by GET, and never written to logs or audit
  events.

### Webhooks

- URLs must be https. http is accepted only when WEBHOOK_ALLOW_INSECURE=1 on
  the server, which is for local development only. Credentials in the URL,
  localhost names, loopback, private, link-local and cloud metadata addresses
  are rejected at creation, and the dispatcher checks resolved addresses again
  unless insecure mode is on.
- The signing secret (whsec_ plus 43 base64url chars) is returned once and
  stored only sealed. Each delivery carries BC-Webhook-Id,
  BC-Webhook-Timestamp (unix seconds) and BC-Webhook-Signature, computed as
  v1= plus the hex HMAC-SHA256 of "<timestamp>.<body>" keyed by the signing
  secret.
- Receivers should verify before trusting the payload. Example in Node:

  import { verifyWebhookSignature } from '@bc/domain/secrets';

  const ok = verifyWebhookSignature(
    signingSecret,                                    // from POST /v1/webhooks
    Number(req.headers['bc-webhook-timestamp']),
    rawBody,                                          // the exact request body string
    req.headers['bc-webhook-signature'],
    Math.floor(Date.now() / 1000),
  );

  verifyWebhookSignature rejects stale timestamps (300 seconds by default) and
  compares in constant time.
- Payloads contain ids, versions and event metadata only. Record field values
  are never sent. Response bodies from receivers are never stored or logged;
  only a short error code (timeout, network, http_<status>, blocked_address,
  bad_url) is kept.

### Secret sealing and logging

- BC_SECRET_KEY is 32 bytes, base64 (openssl rand -base64 32). Model keys and
  webhook secrets are sealed with AES-256-GCM bound to the tenant id and a
  purpose label, so a sealed value copied to another tenant or purpose fails
  to open. Without BC_SECRET_KEY, setting a model key or creating a webhook
  returns 503 NOT_CONFIGURED.
- Never log API keys, webhook secrets, signing secrets, model keys or record
  values. The API redacts the authorization header; the webhook dispatcher
  logs delivery ids, event types, outcomes and error codes only.

## Limits

- 10 unrevoked API keys per workspace; the 11th create returns 400.
- 5 webhook endpoints per workspace.
- 30 custom fields per object type; fields cannot be removed or renamed yet,
  only added.
- Graph walks return at most 100 nodes; truncated is true when more were
  reachable. Archived records are left out.
- History limit is 200 versions per request.

## How to test

- tests/integration/m10.test.ts runs the whole surface against the real API
  and a cloned Postgres database: history diffs, lineage, graph, custom
  fields with export, API key scopes and revocation, a signed webhook
  delivery to a local receiver with a retry case, and the BYOK seal check.
- tests/security/rls-coverage.test.ts requires RLS on all five new tenant
  tables (object_versions, api_keys, webhook_endpoints, webhook_deliveries,
  workspace_settings); tenant-isolation.test.ts proves cross-tenant reads
  return nothing; db-roles.test.ts proves bc_runtime cannot read
  auth_private.api_key_directory while bc_resolver can and has no public
  grants.
- Run: pnpm lint && pnpm typecheck &&
  npx vitest run --config tests/integration/vitest.config.ts &&
  npx vitest run --config tests/security/vitest.config.ts
