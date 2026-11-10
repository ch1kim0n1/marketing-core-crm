# API contracts v1 — implementation baseline

Status: proposed; owners E1/E4. The initial machine-readable OpenAPI 3.1 contract is [packages/contracts/openapi.json](../packages/contracts/openapi.json); it is NOT yet reviewed, generated into a client, or proven in CI. It uses `X-Workspace-ID` on every tenant-bound route, verified against the authenticated bearer identity. The starter now contains named response envelopes and workspace/bootstrap/export routes; all schemas, semantics, pagination behavior and generated clients still require contract tests before freeze.

## Transport and identity
HTTPS JSON, UTF-8, version prefix /v1. Bearer OIDC access token verified server-side (issuer, audience, expiry, signature); tenant resolved from authenticated membership and explicit workspace selection, never trusted from request body. Every response has X-Request-ID; tenant-bound requests require verified X-Workspace-ID; writes require Idempotency-Key (UUID or opaque 1–128 chars) scoped to tenant, principal, operation, payload hash, TTL >=24h. Reuse with different payload returns 409 IDEMPOTENCY_CONFLICT. Pagination cursor is opaque and signed; max limit 100. RFC3339 UTC timestamps, UUIDv7 or UUIDv4 IDs consistently by ADR.

## Response envelope
Success: {"data": {...}, "meta":{"request_id":"...", "next_cursor":null}}.
Failure: {"error":{"code":"VALIDATION_ERROR","message":"...","details":[{"path":"data.email","reason":"invalid_format"}],"request_id":"..."}}.
HTTP: 400 invalid input, 401 unauthenticated, 403 unauthorized, 404 missing/inaccessible resource, 409 conflict, 413 upload too large, 422 semantically invalid mapping, 429 rate limit, 500 internal, 503 dependency unavailable. Never expose stack traces or other tenants' identifiers.

## Platform
GET /v1/object-types?status=published; POST /v1/object-types {key, schema_json, fields, relations}; POST /v1/object-types/{id}/publish {expected_version}; GET /v1/objects?type_id=&cursor=&limit=&filter=; POST /v1/objects {type_id,data,source_ref?}; GET /v1/objects/{id}; PATCH /v1/objects/{id} {expected_version,patch}; DELETE /v1/objects/{id} {expected_version} (soft delete); POST /v1/relations {relation_type_id,source_id,target_id}; DELETE /v1/relations/{id}; GET /v1/audit?resource_id=. Filter language is validated typed AST; never interpolate user SQL.

## Imports
POST /v1/imports {filename,size_bytes,sha256} -> {import_id,upload_url,expires_at} using short-lived scoped upload URL. POST /v1/imports/{id}/complete-upload {sha256} verifies server-side artifact. GET /v1/imports/{id} -> {state,stage_progress,counts,errors}. GET /v1/imports/{id}/profile -> detected tables/columns, key candidates, relationships, sample values with redaction. POST /v1/imports/{id}/mapping {mapping_ir,expected_revision} -> new mapping revision. POST /v1/imports/{id}/validate -> validation job; GET /v1/imports/{id}/validation -> warnings/errors/preview counts. POST /v1/imports/{id}/approve {mapping_hash,validation_hash} -> approval token bound to user, tenant, versions. POST /v1/imports/{id}/execute {approval_token}; POST /v1/imports/{id}/cancel; GET /v1/imports/{id}/reconciliation; GET /v1/imports/{id}/rejected-rows?cursor=. Approval invalidated by any mapping/source/schema change. Execution is asynchronous, never inline in HTTP request.

## CRM
GET /v1/crm/views?type=; POST /v1/crm/views {type,filter_ast,sort,columns}; POST /v1/crm/pipelines {name,stages:[{key,name,position}]}; POST /v1/crm/deals/{id}/transition {to_stage,expected_version}; POST /v1/crm/segments {name,filter_ast}; GET /v1/crm/segments/{id}/members?cursor=; GET /v1/crm/metrics?metric=&window=&timezone=. All use object/relation layer and tenant authz.

## Agents
GET /v1/capabilities -> authorized capability descriptors only. POST /v1/agent/plans {request,context_refs} -> {plan_id,steps,preconditions,approval_required,plan_hash}. POST /v1/agent/plans/{id}/preview -> {diff,warnings,affected_count,expires_at}; POST /v1/agent/plans/{id}/approve {plan_hash}; POST /v1/agent/plans/{id}/execute {plan_hash}; GET /v1/agent/executions/{id} -> immutable step statuses and verification results. Never accept arbitrary tool definitions from client.

## Contract tests
For each endpoint: valid request, missing token, wrong tenant, insufficient grant, invalid schema, stale expected_version, duplicate idempotency key, pagination consistency, rate limit and correlation ID. Generate TS SDK from OpenAPI and fail CI on incompatible contract changes without versioning.
