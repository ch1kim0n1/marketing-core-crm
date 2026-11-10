# Canonical vocabulary and cross-module contracts (v1)

**This file resolves naming drift.** Proposed engineering baseline, pending ADR signoff. It takes precedence over inconsistent examples in older Markdown until those examples are updated. Implementation schemas/OpenAPI supersede prose once ratified.

## IDs, tenancy and types
- Identifiers: UUIDs for tenant, principal, object, type, relation, artifact, import, execution; generated server-side. External source keys stay separate strings and are never treated as internal IDs.
- Timestamps: timestamptz stored in UTC and returned RFC3339 with timezone. Date-only values remain dates.
- Money: decimal integer **minor units** plus ISO-4217 currency; never binary float.
- User identity: validated OIDC `iss` + `sub` yields a collision-resistant identity_key stored as `principals.subject` (see workspace-bootstrap-and-identity-resolution.md); principal is tenant-scoped with compound `(tenant_id,id)` key.
- Tenant choice: client may select accessible workspace in route/header; server checks membership on every request and establishes transaction-scoped `app.tenant_id` for DB RLS. Never read tenant from untrusted object body.
- Auth permission names: `schema:write`, `object:read`, `object:create`, `object:update`, `object:archive`, `relation:create`, `import:create`, `import:approve`, `import:execute`, `audit:read`, `agent:plan`, `agent:execute`. Wildcards are admin-only and auditable.
- Errors: `{error:{code,message,details?,request_id}}`. Success: `{data,meta:{request_id,next_cursor?}}`. HTTP 404 can conceal inaccessible object existence.

## Canonical database names (use exactly)
`tenants(id,slug,status,created_at)`
`principals(id,tenant_id,subject,kind,created_at)`
`roles(id,tenant_id,name)`
`memberships(tenant_id,principal_id,role_id)`
`grants(id,tenant_id,role_id,capability,resource_type,conditions)`
`object_types(id,tenant_id,key,version,schema_json,status)`
`relation_types(id,tenant_id,key,source_type_id,target_type_id,cardinality,on_delete)`
`objects(id,tenant_id,type_id,data,version,source_ref,created_at,updated_at,deleted_at)`
`object_relations(id,tenant_id,relation_type_id,source_id,target_id,created_at)`
`source_artifacts(id,tenant_id,sha256,storage_key,uploaded_by,retention_until,metadata)`
`import_jobs(id,tenant_id,artifact_id,state,current_mapping_revision,job_revision,created_by,created_at,updated_at)`
`mapping_revisions(id,tenant_id,import_id,revision,ir_json,ir_sha256,created_by,created_at)`
`staging_rows(id,tenant_id,import_id,table_key,row_number,payload,validation_status,errors)`
`import_batches(id,tenant_id,import_id,batch_number,state,row_count,committed_at)`
`audit_events(id,tenant_id,actor_id,capability,target_type,target_id,request_id,before_hash,after_hash,outcome,created_at)`
`outbox_events(id,tenant_id,event_type,payload,created_at,delivered_at)`
`agent_plans(id,tenant_id,principal_id,plan_hash,state,steps,expires_at)`
`agent_approvals(id,tenant_id,plan_id,approved_by,plan_hash,expires_at)`
`agent_executions(id,tenant_id,plan_id,state,started_at,finished_at)`
`agent_execution_steps(id,tenant_id,execution_id,step_number,capability,state,result)`

**Rename guidance:** `principals.external_subject` → `principals.subject`; `object_types.json_schema` → `object_types.schema_json`; `object_relations.source_object_id/target_object_id` → `source_id/target_id`; `objects.source_id` → `source_ref`. `source_ref` is provenance, not a relational FK to another tenant.

## Core module ownership
`packages/contracts`: versioned OpenAPI, JSON schemas, generated SDK, error types; no runtime DB imports.
`packages/authz`: policy evaluation and tenant context, shared by API/worker/agent.
`packages/domain`: business object schemas, validation, record/relation capabilities; **no** CRM-only assumptions.
`packages/db`: SQL repositories, migration scripts, tenant transaction helper.
`packages/semantic`: catalog, type/relation semantics, mapping type resolver.
`packages/migration-core`: file profiling, mapping IR, validation and compiled transform DAG; no direct external network calls.
`packages/agent-runtime`: capability catalog, plan parser, approval and execution orchestration.
`apps/api`: transport/auth boundary, request validation, idempotency, tracing.
`apps/web`: generated-client UI and accessible journeys; no direct DB access.
`workers/import-worker`: durable import transitions, checkpoints, reconciliation.
`workers/intelligence-worker`: post-MVP forecasting, backtests, abstention.

## Object contract
`ObjectRecord {id,tenant_id,type_id,data,version,source_ref?,created_at,updated_at,deleted_at?}`.
Object type is uniquely identified by `tenant_id + key + version`; a published definition is immutable. An object retains exact type version ID unless migrated through a separate audited schema migration.

Exact JSON Schema: [mapping-ir.v1.schema.json](../packages/contracts/schemas/mapping-ir.v1.schema.json). Exact initial OpenAPI: [openapi.json](../packages/contracts/openapi.json). Initial SQL schema: [0001](../packages/db/migrations/0001_initial.sql), [0002](../packages/db/migrations/0002_integrity_and_approvals.sql), [0003](../packages/db/migrations/0003_workspace_directory.sql) and [0004](../packages/db/migrations/0004_import_runtime.sql) (import job metadata, relation intents, worker queue). These source artifacts are proposed, not validated or deployed.

## Mapping contract
`MappingIR {version:"1",source:{artifact_id,table},target_type,target_type_version:number,key:string[],fields:[{source,target,transform,args?}],relationships:[{source_field,target_type,lookup_field,relation_type,on_missing:"quarantine"|"reject"}],on_duplicate:"review"|"skip"|"reject",unmatched_relation:"quarantine"|"reject"}`. Allowed transforms are named and versioned; no executable strings. Compiler binds immutable artifact checksum, schema version, IR hash, compiler version and caller approval. Source row identity = artifact checksum + table key + row index; do not use mutable filename.

## Read/write contract
Every write: authenticated principal → tenant membership → field/capability policy → schema validation → version precondition → DB tenant transaction → mutation + audit + outbox → response. No direct browser/LLM database access. Import writes and agent writes use the same domain/policy layer.

## Import error and warning codes (v1)
Stable `error.code` / row `error_code` values used by fixtures F01–F13. Add new codes here first; never reuse a code with new meaning.
- Request/job (fatal): `VALIDATION_ERROR` 400, `UPLOAD_TOO_LARGE` 413, `IDEMPOTENCY_CONFLICT` 409, `INVALID_IMPORT_STATE` 409, `DECOMPRESSION_LIMIT_EXCEEDED`, `UNSAFE_ARCHIVE_PATH`, `INVALID_JSON`, `NESTING_LIMIT_EXCEEDED` (job → `FAILED`, zero staging rows).
- Row (quarantine): `INVALID_DECIMAL`, `INVALID_DATE`, `INVALID_CURRENCY`, `DUPLICATE_KEY`, `SCHEMA_VIOLATION`. Relation intent (quarantined separately from rows): `MISSING_RELATION_TARGET`, `AMBIGUOUS_RELATION_TARGET` (more than one exact match; never auto-picked).
- Warning (needs acknowledgement where marked): `ENCODING_NOT_UTF8` (ack required), `FORMULA_LIKE_VALUE`, `DUPLICATE_ARTIFACT`. Column: `ARRAY_NOT_SCALAR`.
Seed object/relation types for fixtures: [object-types.v1.json](../tests/fixtures/object-types.v1.json).

## Consistency risks to test
Multiple type versions; contact/company relationship cardinality; duplicate source rows with changed source ordering; cross-tenant references; retry after unknown commit outcome; schema changes after import preview; reopened browser session after approval; concurrent mutation between plan preview and execute.