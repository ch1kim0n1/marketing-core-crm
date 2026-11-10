# Database schema, migration discipline and invariants

Status: proposed baseline. Owner E1. PostgreSQL 16+; validate chosen runtime version by ADR.

## Starter DDL (illustrative; refine into numbered SQL migrations)

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE tenants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE principals (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), subject text NOT NULL, kind text NOT NULL CHECK (kind IN ('user','service')), UNIQUE (tenant_id, subject), UNIQUE (tenant_id,id));
CREATE TABLE object_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), key text NOT NULL, version integer NOT NULL CHECK (version>0), schema_json jsonb NOT NULL, status text NOT NULL CHECK (status IN ('draft','published','retired')), UNIQUE(tenant_id,key,version), UNIQUE(tenant_id,id));
CREATE TABLE objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), type_id uuid NOT NULL, data jsonb NOT NULL, version bigint NOT NULL DEFAULT 1, source_ref jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz, UNIQUE(tenant_id,id), FOREIGN KEY(tenant_id,type_id) REFERENCES object_types(tenant_id,id));
CREATE TABLE relation_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), key text NOT NULL, source_type_id uuid NOT NULL, target_type_id uuid NOT NULL, cardinality text NOT NULL, UNIQUE(tenant_id,id), UNIQUE(tenant_id,key), FOREIGN KEY(tenant_id,source_type_id) REFERENCES object_types(tenant_id,id), FOREIGN KEY(tenant_id,target_type_id) REFERENCES object_types(tenant_id,id));
CREATE TABLE object_relations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), relation_type_id uuid NOT NULL, source_id uuid NOT NULL, target_id uuid NOT NULL, UNIQUE(tenant_id,id), UNIQUE(tenant_id,relation_type_id,source_id,target_id), FOREIGN KEY(tenant_id,relation_type_id) REFERENCES relation_types(tenant_id,id), FOREIGN KEY(tenant_id,source_id) REFERENCES objects(tenant_id,id), FOREIGN KEY(tenant_id,target_id) REFERENCES objects(tenant_id,id));
CREATE INDEX objects_tenant_type_idx ON objects(tenant_id,type_id,created_at,id) WHERE deleted_at IS NULL;
CREATE INDEX relations_source_idx ON object_relations(tenant_id,source_id);
CREATE INDEX relations_target_idx ON object_relations(tenant_id,target_id);
```

Additional numbered migrations: memberships, roles, grants, source_artifacts, import_jobs, mapping_revisions, staging_rows, import_errors, import_batches, audit_events, outbox_events, execution_plans, execution_steps, approvals. These are REQUIRED before their features ship; do not treat starter DDL as complete schema.

## Mandatory invariants
- Composite foreign keys include tenant_id. Database rejects cross-tenant relation even if application validation fails.
- Use SET LOCAL app.tenant_id inside transaction with PostgreSQL RLS policies on all tenant-owned tables. Never use shared privileged DB role for user requests. Service admin bypass requires separately audited role.
- All mutations write audit and outbox events in same DB transaction. Outbox delivery is at least once; consumers deduplicate by event ID.
- Object updates use WHERE tenant_id=? AND id=? AND version=?; zero updated rows -> 409 or 404 after authorization-safe lookup.
- Published schemas immutable; changes create a new version and a backfill plan.
- Delete semantics: soft delete object, relation policy RESTRICT/CASCADE/SET_NULL defined per relation type, never implicit data loss.
- Sensitive columns and source files have retention/deletion policy; redact audit event payloads.

## Migration workflow
Numbered forward-only migrations committed with code. Expand/backfill/contract for breaking changes. CI creates fresh database, migrates up, runs integrity tests, migrates from previous released schema, verifies compatibility. Production deploy runs migration once under lock, with backup/PITR verification and rollback procedure (typically forward fix, not unsafe down migration).

## DB tests
Cross-tenant FK rejection; RLS with missing tenant context returns no rows; unauthorized role cannot disable RLS; concurrent version updates; uniqueness conflicts; cascading policy; interrupted migration; replayed outbox event; restore from backup and verify counts.
