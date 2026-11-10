# Data platform: implementation specification

**Status:** Proposed. **Owner:** E1. **Phase:** 0–1.

## Goal and boundary

Provide multi-tenant, schema-flexible but relationally constrained business objects. This service owns object types, instances, relations, field definitions, versioning and permissioned CRUD. It does not own CRM screens or model prompts.

See [canonical names](canonical-contracts.md), [SQL migrations](../packages/db/migrations/README.md), and [contract implementation guide](contract-implementation-guide.md). The names and constraints in versioned migration files take precedence over this prose.

## Core PostgreSQL tables

- tenants(id uuid PK, slug unique, status, created_at)
- principals(id uuid PK, tenant_id FK, kind, subject, created_at)
- memberships(tenant_id, principal_id, role_id, unique pair)
- roles(id uuid PK, tenant_id, name); grants(id uuid PK, tenant_id, role_id, capability, resource_type, conditions jsonb)
- object_types(id uuid PK, tenant_id, key, version, schema_json jsonb, status, unique tenant/key/version)
- relation_types(id uuid PK, tenant_id, key, source_type_id, target_type_id, cardinality, on_delete)
- objects(id uuid PK, tenant_id, type_id, data jsonb, source_ref jsonb nullable, version int, created_at, updated_at, deleted_at nullable)
- object_relations(id uuid PK, tenant_id, relation_type_id, source_id, target_id, created_at)
- source_artifacts(id uuid PK, tenant_id, sha256, storage_key, uploaded_by, retention_until, metadata jsonb)
- audit_events(id uuid PK, tenant_id, actor_id, capability, target_type, target_id, request_id, before_hash, after_hash, outcome, created_at)

All FKs that cross tenant-owned tables must ensure tenant consistency (composite keys or checked transactional constraints). Index objects(tenant_id,type_id,created_at), GIN(data) where measured useful, relations by both endpoints. Use row-level security as defense in depth; application authorization remains mandatory.

## Write protocol

1. Authenticate principal and resolve tenant from trusted session, never request body.
2. Authorize capability and field-level scope.
3. Validate object against published versioned schema.
4. Enforce referential/cardinality constraints transactionally.
5. Apply optimistic concurrency via expected version; reject mismatch with 409.
6. Persist object and audit/outbox record in same transaction.
7. Return stable ID, version and correlation ID.

## API contracts (initial)

- POST /v1/object-types: create draft type; requires schema:write.
- POST /v1/object-types/{id}/publish: validate compatibility and publish version.
- GET /v1/objects?type_id=&cursor=&limit=&filter=: tenant-scoped cursor pagination, limit <=100.
- POST /v1/objects: typed payload + idempotency key; requires object:create.
- PATCH /v1/objects/{id}: patch + expected_version; requires object:update.
- POST /v1/relations: typed endpoints; requires relation:create.
- GET /v1/audit?resource_id=: authorized audit query.

Responses use {data, meta:{request_id, next_cursor?}}; errors use {error:{code,message,details?,request_id}}. IDs are opaque. API returns 403 for denied access and 404 for inaccessible object IDs where needed to avoid enumeration.

## Tests and exit gate

Two tenants with identical external IDs cannot read or mutate each other's records. Fuzz invalid JSON schemas and nested payloads. Test duplicate idempotency keys, concurrent updates, dangling relations, pagination stability, role revocation and RLS bypass attempts. Phase gate: all authorization invariants and import fixture referential integrity pass.
