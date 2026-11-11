# M11a members, invitations, retention and workspace lifecycle

Status: built in M11a (contract v13). Covers the four standard roles,
email-free invitation links, member role changes and removal, workspace soft
delete and purge, the retention job, the AI settings switch and consent for a
workspace model key, and custom field rename and archive. The machine readable
contract is packages/contracts/openapi.json; the port interfaces are the M11a
section of packages/contracts/src/domain-ports.ts. The schema is migration
packages/db/migrations/0008_m11_members_retention.sql.

## What M11a adds

- Roles: every workspace has four standard roles seeded by
  public.seed_standard_roles: owner, admin, member and viewer. Custom roles
  are unchanged; the standard roles cover the product today.
- Invitations: a workspace admin invites a person by email and role. The
  product returns an accept link that carries a single use token. The invited
  person signs in and accepts the link to join.
- Member management: admins list members and invitations, change a member's
  role and remove a member. Removing a member revokes their API keys and
  deactivates their webhook endpoints in the same transaction.
- Workspace delete: the owner deletes a workspace by typing its name. The
  workspace becomes inaccessible at once and is purged after a grace period.
- Retention: the import worker removes old uploads, cancels stale imports,
  prunes old audit events and reports deleted workspaces due for purge.
- AI settings: workspace admins can turn the assistant off per workspace, and
  storing a workspace model key now requires accepting the provider terms.
- Custom fields: admins can rename a field's label and archive a field.
  Archived fields keep stored values but refuse new writes.

## Standard roles

Each role is a row in public.roles with grants in public.grants. GET
/v1/workspace/roles lists them with their capability arrays.

| Role | Capabilities | Meaning |
|---|---|---|
| owner | `*` | Everything, including `workspace:owner`. |
| admin | all normal capabilities except `workspace:owner` | Manage members, invitations, settings, keys, webhooks, schemas, records, imports, audit read, agents. |
| member | `object:read`, `object:create`, `object:update`, `object:archive`, `relation:create`, `import:create`, `import:approve`, `import:execute`, `agent:plan` | Work with records and imports. No audit read, no admin routes. |
| viewer | `object:read` | Read records only. |

`workspace:owner` is new in M11a. It guards the owner only operations:
deleting the workspace and touching the owner role. API keys never receive
it, so a key can never delete a workspace or manage the owner.

Migration 0008 backfills the four roles into every existing tenant inside its
tenant context, and provisioning calls the same function for new tenants.

## Invitations

Flow:

1. An admin POSTs /v1/workspaces/{id}/invitations with `{email, role_id}`.
   The email is trimmed, lowercased and checked (max 254 characters). Valid
   roles are admin, member and viewer; owner cannot be invited.
2. The API generates a token `bci_` plus 43 base64url characters from 32
   random bytes, stores only its SHA-256 hex in public.workspace_invitations,
   and returns `{id, expires_at, role_id, accept_url}`. The accept URL is
   `${WEB_PUBLIC_URL}/invite#token=<token>`; the token sits in the URL
   fragment so it never reaches a server log or a Referer header.
3. The invited person opens the link, signs in, and the web app POSTs
   /v1/invitations/accept with `{token}` and no workspace header.
4. Acceptance resolves the token hash through auth_private.invitation_directory
   (readable only by bc_resolver) to find the tenant, then runs in the
   acceptor's own tenant transaction: it rechecks the invitation under RLS,
   creates or finds the principal, inserts the membership, marks the
   invitation accepted and writes an audit event.

Rules:

- Tokens expire after 7 days.
- A pending invitation for the same email, or more than 20 pending
  invitations, is a 409 CONFLICT.
- Unknown, revoked, used or expired tokens all return the same 404 NOT_FOUND
  with message "Invitation link is not valid." Wrong tokens are
  indistinguishable.
- If the sign-in token carries an email claim that does not match the
  invitation email, accept returns 403 FORBIDDEN. The check is
  case-insensitive.
- Accepting when already a member succeeds only in the same role; a different
  role is 409 CONFLICT.
- Invitation rows and audit events never store the raw token. Tests assert
  the token string does not appear in audit_events or in captured server
  logs.

GET /v1/workspace/invitations lists pending and closed invitations (never the
token). DELETE /v1/workspace/invitations/{id} revokes a pending invitation
and is idempotent.

## Members

GET /v1/workspace/members lists principals with `role`, `role_id`, `email`
and resolved capabilities. GET/PATCH/DELETE on /v1/workspace/members/
{principal_id} require `workspace:admin`, except that granting or changing
the owner role additionally requires `workspace:owner`, which only the owner
holds.

- PATCH changes the role. The last owner cannot be demoted: the repository
  raises CONFLICT (409).
- DELETE removes the member. The same transaction revokes that principal's
  API keys and deactivates their webhook endpoints, and returns counts in
  MemberRemoved (`api_keys_revoked`, `webhooks_deactivated`). The last owner
  cannot be removed (409).
- Role changes and removals write audit events.

After removal the directory trigger deletes the workspace directory row, so
the next bearer request finds no membership and API-key lookups fail.

## Workspace delete and purge

POST /v1/workspaces/{id}/delete requires `workspace:owner` and a body
`{confirm_name}` that must equal the workspace name exactly. On success the
tenant row gets `status='deleted'`, `deleted_at` and
`purge_after = now() + RETENTION_PURGE_DAYS` (default 30 days) and the
response returns `{id, deleted_at, purge_after}`.

A deleted workspace is immediately inaccessible: every tenant-scoped request
returns 404 NOT_FOUND, its API keys stop working, and it disappears from
GET /v1/workspaces. Other workspaces are unaffected.

public.purge_tenant(uuid) does the hard delete. It runs only for tenants with
`status='deleted'` and `purge_after <= now()`, deletes the tenant's rows in
every public table with a tenant_id column plus the worker queue rows, and
finally the tenant row. It is transactional and raises if foreign key cycles
prevent completion. EXECUTE is revoked from PUBLIC and granted to no runtime
or resolver role; only the migration role can call it. Tests call it on the
migrator connection after backdating purge_after.

## Retention

The import worker runs a retention pass every RETENTION_INTERVAL_MS
(default 3600000) when RETENTION_ENABLED=1. Each pass:

1. Cancels import jobs that are not terminal and have not been updated
   since the upload cutoff.
2. Finds source_artifacts older than RETENTION_UPLOAD_DAYS (default 30) in
   batches, deletes each object through ArtifactStore.delete and marks the
   row purged.
3. Prunes audit_events older than RETENTION_AUDIT_DAYS (default 365). The
   append-only trigger allows DELETE only inside a transaction that sets
   app.audit_retention, which the retention store does per transaction;
   the runtime role has no DELETE grant.
4. Calls public.purge_tenant for every deleted workspace whose purge_after
   has passed, so the 30 day grace period ends in a real purge without an
   operator step.

GET /v1/workspace/retention returns the policy in days plus
`uploads_pending_removal` and `oldest_upload_at`. ArtifactStore gained
optional `delete(key)` and `ensureCors(origins)`; the S3 store implements
them and the memory store implements delete for tests.

## AI settings and consent

workspace_settings gained `ai_enabled` (default true) and
`model_terms_accepted_at`. GET/PATCH /v1/workspace/ai-settings require
`workspace:admin`.

- With `ai_enabled=false`, POST /v1/assistant/ask returns 403 AI_DISABLED.
- PUT /v1/workspace/model-key now requires `accept_terms: true` in the body.
  Consent is recorded in the same statement that stores the sealed key, and
  ModelKeyStatus and WorkspaceModelSettings expose `terms_accepted_at`.
  Requests without `accept_terms: true` return 400 VALIDATION_ERROR.
- Raw model keys are never returned, logged or stored unsealed; GET reports
  only source, provider, model, last4 and timestamps.

## Custom field edit

PATCH /v1/custom-fields/{type}/{key} accepts `{label?, archived?}` (at least
one). Renaming updates the label; `archived: true` hides the field from
forms and lists and makes object writes that set it fail validation, while
stored values and history are kept. CustomField responses include
`archived`. Unknown fields return 404; an empty patch returns 400.

## How to test

Local and CI:

- `pnpm exec vitest run --config tests/integration/vitest.config.ts
  tests/integration/m11.test.ts` runs the full flow on real Postgres
  through the API harness: roles, invite, accept, role change, removal with
  key and webhook revocation, last owner protection, single use tokens,
  workspace delete, manual purge_tenant and the retention job.
- `pnpm test:security` includes tests/security/m11.test.ts for the
  invitation directory grants, purge_tenant EXECUTE denial and
  workspace_invitations RLS, plus the API-level checks inside m11.test.ts
  (cross tenant lists, API key refusals, token secrecy in audit and logs).
- `node scripts/db-roles-check.mjs` and `pnpm db:roles:dev` keep the
  least-privilege roles in sync.
- Staging: `node scripts/staging-smoke.mjs` ends with a guarded `m11a` step
  that reads roles, ai-settings and retention. It reports ok:false without
  failing on a fresh seed or older deploy.

## Rollback notes for migration 0008

There is no down migration. If 0008 must be reverted:

1. Deploy code that does not depend on the new columns and functions first
   (roles, invitations, lifecycle, ai settings, retention endpoints and the
   purge sweep). The new columns are additive, so old code ignores them.
2. To remove the schema changes, write a forward migration that drops, in
   order: the invitation directory trigger and table
   auth_private.invitation_directory, public.workspace_invitations,
   public.purge_tenant, the retention columns on source_artifacts and
   import_jobs, the ai columns on workspace_settings, the lifecycle columns
   on tenants, and finally public.seed_standard_roles. Drop indexes first.
   Data in those tables is lost; take a backup first.
3. Roles seeded by seed_standard_roles are ordinary rows in public.roles and
   public.grants; deleting them removes the four standard roles from every
   tenant. Memberships reference roles by id, so remove or remap
   memberships before deleting roles.
4. Deleted tenants awaiting purge are not recoverable through the
   application; restore from backup if needed before dropping the columns.

## Open items

- Legal review of the model provider terms shown at consent time and of the
  retention defaults; tracked as O-003 and O-006 in DECISIONS.md (working
  defaults D-008 and D-009).
- Auth0 production setup for real sign-in; see auth0-setup.md. The local
  mock issuer must be removed before any public domain.
- Email delivery for invitations is out of scope: today the admin copies
  the accept link and sends it themselves.
