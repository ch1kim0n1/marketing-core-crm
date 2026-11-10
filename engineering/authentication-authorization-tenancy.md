# Authentication, workspace membership, policies and isolation

Status: proposed. E1 owns tenant/roles, E4 API boundary, E3 UX, E5 deployment/QA. Product must not depend on a single vendor's proprietary identity claims.

## Identity boundary
Use OIDC discovery/JWKS; validate signature, issuer, audience, exp, nbf and token type on every API request. Principal identity is unique by issuer + subject. Persist deterministic length-prefixed-issuer-plus-subject SHA256 identity_key in principals.subject; see workspace-bootstrap-and-identity-resolution.md. Browser security: secure HttpOnly SameSite cookies with CSRF protection if cookie sessions; otherwise short-lived bearer tokens, never stored in localStorage with unrestricted script access.

## Workspace lifecycle
1. New authorized user signs in and chooses create workspace or accept invitation.
2. Provision tenant through restricted bootstrap endpoint (not generic tenant CRUD). Create principal, owner role and membership in one transaction; owner can invite members.
3. Other users accept single-use time-limited invitation linked to verified email/identity and target tenant. Do not trust invite alone without valid authentication.
4. User selects workspace; API receives `X-Workspace-ID`. Its narrow AuthResolver checks private identity directory for candidate tenancy, then runtime transaction sets tenant context and checks authoritative principal/membership under RLS **before any domain query**. See [workspace bootstrap protocol](workspace-bootstrap-and-identity-resolution.md). If route also specifies workspace ID, it must match the header.
5. On role change or membership revocation, subsequent requests and active jobs must reauthorize at next safe checkpoint. Access tokens with old claims are not sufficient proof of active membership.
6. Tenant suspension blocks ordinary reads/writes; audited recovery/retention flows need separate service privileges.

## v1 roles and scope
Owner: full tenant administration, risky imports/exports and access policy; cannot bypass security release safeguards.
Admin: schema/import, user invitations, CRM and audit operations except transfer of ownership.
Marketer: contacts/leads/segments/campaign metadata per scope; no role policy changes.
Salesperson: contact and assigned lead/deal CRUD, activities and authorized views; cannot edit other owners' records unless granted.
Viewer: authorized read-only records and reporting.
Every capability permission has separate resource/field/row filters in `grants.conditions`; permissions never inferred from UI visibility. Administrative seed grants must live in reviewed migrations or seed scripts.

## Request pipeline
1 Validate bearer; derive server-side identity_key from signed issuer and subject.
2 Query narrow AuthResolver directory for candidate tenant IDs; deny unlisted selection.
3 Open tenant transaction and set `SET LOCAL app.tenant_id` from the candidate ID.
4 Revalidate tenant active, principal and membership roles under RLS; deny otherwise.
5 Authorize capability and row/field scope, then perform domain query/mutation in that same tenant transaction.
6 Audit privileged result and emit correlation ID.
Workers carry signed/persisted actor and tenant claims from job, then reauthorize on each security boundary; no user-provided tenant header reaches background DB unchecked.

Only the private directory is queried outside tenant RLS. It cannot authorize business access. See [0003 workspace directory SQL](../packages/db/migrations/0003_workspace_directory.sql).

## Service-to-service auth
Separate service principals with explicit tenant-scoped capabilities. Rotate secrets, restrict network and use audited deployment identities. A global maintenance role is isolated from public request handlers and never reuses runtime DB credentials. Never store raw API tokens in CRM objects.

## Failure behavior and tests
Missing/expired JWT → 401; active JWT with no membership → 403 (or 404 for hidden resources); inaccessible object → 404; stale object version → 409. Tests include invite replay, spoofed workspace header, cross-tenant session switch, revoked role mid-import, service token misuse, missing DB tenant GUC, direct DB access with runtime creds, conflicting issuer/sub, stale cached roles and field-level redaction.

## Handoff gate
Engineering can implement provider-neutral OIDC integration before selecting a commercial supplier. Production provider and data residency remain leadership/ops decisions, but no auth boundary contracts may vary between environments.