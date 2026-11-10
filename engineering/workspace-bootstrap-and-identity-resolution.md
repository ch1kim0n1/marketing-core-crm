# Workspace bootstrap, directory and first-login protocol

Status: proposed mandatory security design. Owner E1/E4/E5. This resolves the apparent circular dependency between RLS-protected membership tables and the "list my workspaces" API.

## Identity key
Use validated OIDC `iss` and `sub`; normalize into a collision-resistant `identity_key` = lowercase hex SHA256(length-prefixed UTF-8 issuer, then subject). Persist in `principals.subject` (the field name remains `subject` for compatibility), not the unaudited raw client header. Identity key never comes from client body. Provider changes require verified account linking rather than matching email alone.

## Two paths
**Workspace discovery and first login:** After validating signed bearer token, the API's narrowly scoped `AuthResolver` looks up identity_key in `auth_private.workspace_directory`, a private *global membership index* containing only tenant and principal IDs. This is NOT proof of authorization to a business record. Resolver DB identity has SELECT on that private table only; it does not have broad domain table access or general BYPASSRLS permissions.

**Tenant-scoped business request:** Parse requested `X-Workspace-ID`; query resolver to confirm a candidate membership; then open runtime DB transaction with `SET LOCAL app.tenant_id = selected UUID`. Re-query **authoritative** `principals` and `memberships` under RLS, check active tenant and required capability; only then execute domain SQL in that transaction. Directory being stale must never grant access. Any mismatch -> fail closed and queue directory repair. Workspace URL ID, when present, must match header.

## First workspace creation
`POST /v1/workspaces` uses a restricted authenticated bootstrap operation with dedicated provisioning identity, not public domain CRUD. Transaction: create tenant, principal using identity_key, owner role with approved grants and membership. Membership trigger populates private directory. Return workspace and audit. Anti-abuse rate limits/captcha/business signup policy apply. Setup must be idempotent.

## Invitations
Admin creates single-use short-lived invitation linked to tenant, email and role; store only SHA256(token), not raw token. MVP may display secure copyable invite URL instead of sending an email. On acceptance, user signs in, matches verified email claim or passes approved identity verification, consumes token transactionally, creates principal/membership, updates directory and logs event. Role revocation updates directory if no role memberships remain. Expired/replayed token must not add membership.

## Worker authority
An import/job stores initiating principal/tenant and approved plan hash. On resume and before privileged writes, worker opens tenant transaction and rechecks principal role and artifact scope. Do not use directory alone to authorize job writes.

## SQL and ownership
[0003 workspace directory and invitations](../packages/db/migrations/0003_workspace_directory.sql) defines private index, sync triggers and invitation storage. Migration owner has DDL/trigger privileges; a *distinct* auth resolver database role only receives schema USAGE and directory SELECT. Runtime DB role does not get access. Production DBA provisions/rotates resolver credentials; never expose them to frontend or LLM.

## Tests
User with A and B memberships sees both via list; user in A cannot list B members or access B objects; user removed from A disappears from directory and immediately fails authoritative RLS/authz; stale directory row cannot authorize; create workspace returns owner on first login; invite can be accepted once; expired token/other email denied; JWT with spoofed iss/sub rejected; mixed-tenant header and route ID denied; runtime database role cannot SELECT auth_private table; resolver cannot read business object tables.