# Authentication, workspace membership, policies and isolation

Status: proposed. E1 owns tenant/roles, E4 API boundary, E3 UX, E5 deployment/QA. Product must not depend on a single vendor's proprietary identity claims.

## Identity boundary
Use OIDC discovery/JWKS; validate signature, issuer, audience, exp, nbf and token type on every API request. Principal identity is unique by issuer + subject (persist a collision-safe normalized subject or separate issuer column by ADR). Browser security: secure HttpOnly SameSite cookies with CSRF protection if cookie sessions; otherwise short-lived bearer tokens, never stored in localStorage with unrestricted script access.

## Workspace lifecycle
1. New authorized user signs in and chooses create workspace or accept invitation.
2. Provision tenant through restricted bootstrap endpoint (not generic tenant CRUD). Create principal, owner role and membership in one transaction; owner can invite members.
3. Other users accept single-use time-limited invitation linked to verified email/identity and target tenant. Do not trust invite alone without valid authentication.
4. User selects workspace; API receives \`X-Workspace-ID\`; resolves matching principal and active membership. No tenant context before authorization.
5. On role change or membership revocation, subsequent requests and active jobs must reauthorize at next safe checkpoint. Access tokens with old claims are not sufficient proof of active membership.
6. Tenant suspension blocks ordinary reads/writes; audited recovery/retention flows need separate service privileges.

## v1 roles and scope
Owner: full tenant administration, risky imports/exports and access policy; cannot bypass security release safeguards.
Admin: schema/import, user invitations, CRM and audit operations except transfer of ownership.
Marketer: contacts/leads/segments/campaign metadata per scope; no role policy changes.
Salesperson: contact and assigned lead/deal CRUD, activities and authorized views; cannot edit other owners' records unless granted.
Viewer: authorized read-only records and reporting.
Every capability permission has separate resource/field/row filters in \`grants.conditions\`; permissions never inferred from UI visibility. Administrative seed grants must live in reviewed migrations or seed scripts.

## Request pipeline
1 Validate bearer; derive global identity issuer+subject.
2 Validate selected workspace and active tenant.
3 Resolve tenant-scoped principal and membership roles; deny otherwise.
4 Authorize capability and row/field scope.
5 Open transaction and set trusted \`SET LOCAL app.tenant_id\`; execute tenant repository only inside that transaction.
6 Audit privileged result and emit correlation ID.
Workers carry signed/persisted actor and tenant claims from job, then reauthorize on each security boundary; no user-provided tenant header reaches background DB unchecked.

## Service-to-service auth
Separate service principals with explicit tenant-scoped capabilities. Rotate secrets, restrict network and use audited deployment identities. A global maintenance role is isolated from public request handlers and never reuses runtime DB credentials. Never store raw API tokens in CRM objects.

## Failure behavior and tests
Missing/expired JWT → 401; active JWT with no membership → 403 (or 404 for hidden resources); inaccessible object → 404; stale object version → 409. Tests include invite replay, spoofed workspace header, cross-tenant session switch, revoked role mid-import, service token misuse, missing DB tenant GUC, direct DB access with runtime creds, conflicting issuer/sub, stale cached roles and field-level redaction.

## Handoff gate
Engineering can implement provider-neutral OIDC integration before selecting a commercial supplier. Production provider and data residency remain leadership/ops decisions, but no auth boundary contracts may vary between environments.