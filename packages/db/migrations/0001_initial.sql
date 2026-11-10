-- Business Core baseline schema, migration 0001 (PROPOSED, UNEXECUTED)
-- PostgreSQL 16+. Review/validate on clean and upgrade databases before production.
-- SECURITY: application roles must not own tables, be superuser, or have BYPASSRLS.
-- Every tenant query runs in a transaction with SET LOCAL app.tenant_id = '<verified-uuid>'.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 slug text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
 created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE principals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 subject text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('user','service')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,subject)
);
CREATE TABLE roles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 name text NOT NULL,
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,name)
);
CREATE TABLE memberships (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 role_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,principal_id,role_id),
 FOREIGN KEY(tenant_id,principal_id) REFERENCES principals(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,role_id) REFERENCES roles(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE grants (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 role_id uuid NOT NULL,
 capability text NOT NULL,
 resource_type text NOT NULL,
 conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,role_id) REFERENCES roles(tenant_id,id) ON DELETE CASCADE
);

CREATE TABLE object_types (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 key text NOT NULL,
 version integer NOT NULL CHECK(version>0),
 schema_json jsonb NOT NULL CHECK(jsonb_typeof(schema_json)='object'),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','retired')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,key,version)
);
CREATE TABLE objects (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 type_id uuid NOT NULL,
 data jsonb NOT NULL CHECK(jsonb_typeof(data)='object'),
 version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 source_ref jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 deleted_at timestamptz,
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,type_id) REFERENCES object_types(tenant_id,id) ON DELETE RESTRICT
);
CREATE TABLE relation_types (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 key text NOT NULL,
 source_type_id uuid NOT NULL,
 target_type_id uuid NOT NULL,
 cardinality text NOT NULL CHECK(cardinality IN ('one_to_one','one_to_many','many_to_one','many_to_many')),
 on_delete text NOT NULL DEFAULT 'restrict' CHECK(on_delete IN ('restrict','cascade','set_null')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,key),
 FOREIGN KEY(tenant_id,source_type_id) REFERENCES object_types(tenant_id,id),
 FOREIGN KEY(tenant_id,target_type_id) REFERENCES object_types(tenant_id,id)
);
CREATE TABLE object_relations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 relation_type_id uuid NOT NULL,
 source_id uuid NOT NULL,
 target_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,relation_type_id,source_id,target_id),
 FOREIGN KEY(tenant_id,relation_type_id) REFERENCES relation_types(tenant_id,id),
 FOREIGN KEY(tenant_id,source_id) REFERENCES objects(tenant_id,id),
 FOREIGN KEY(tenant_id,target_id) REFERENCES objects(tenant_id,id)
);

CREATE TABLE source_artifacts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 storage_key text NOT NULL,
 uploaded_by uuid NOT NULL,
 retention_until timestamptz,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,storage_key),
 FOREIGN KEY(tenant_id,uploaded_by) REFERENCES principals(tenant_id,id)
);
CREATE TABLE import_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 artifact_id uuid NOT NULL,
 state text NOT NULL DEFAULT 'CREATED'
   CHECK(state IN ('CREATED','UPLOADING','UPLOADED','SCANNING','PROFILED','MAPPING_PROPOSED','REVIEW_REQUIRED','VALIDATING','VALIDATED','AWAITING_APPROVAL','APPROVED','IMPORTING','RECONCILING','COMPLETE','FAILED','CANCEL_REQUESTED','CANCELLED','NEEDS_REVIEW')),
 current_mapping_revision integer NOT NULL DEFAULT 0 CHECK(current_mapping_revision>=0),
 job_revision integer NOT NULL DEFAULT 0 CHECK(job_revision>=0),
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,artifact_id) REFERENCES source_artifacts(tenant_id,id),
 FOREIGN KEY(tenant_id,created_by) REFERENCES principals(tenant_id,id)
);
CREATE TABLE mapping_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision>0),
 ir_json jsonb NOT NULL CHECK(jsonb_typeof(ir_json)='object'),
 ir_sha256 text NOT NULL CHECK(ir_sha256 ~ '^[a-f0-9]{64}$'),
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,import_id,revision),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,created_by) REFERENCES principals(tenant_id,id)
);
CREATE TABLE staging_rows (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 table_key text NOT NULL,
 row_number bigint NOT NULL CHECK(row_number>=0),
 source_row_key text NOT NULL,
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 validation_status text NOT NULL DEFAULT 'PENDING'
   CHECK(validation_status IN ('PENDING','VALID','IMPORTED','REJECTED','SKIPPED','QUARANTINED')),
 errors jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(errors)='array'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,import_id,table_key,row_number),
 UNIQUE(tenant_id,import_id,source_row_key),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id)
);
CREATE TABLE import_batches (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 batch_number integer NOT NULL CHECK(batch_number>=0),
 state text NOT NULL CHECK(state IN ('PENDING','COMMITTED','FAILED')),
 row_count integer NOT NULL DEFAULT 0 CHECK(row_count>=0),
 committed_at timestamptz,
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,import_id,batch_number),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id)
);
CREATE TABLE audit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 actor_id uuid,
 capability text NOT NULL,
 target_type text NOT NULL,
 target_id uuid,
 request_id text NOT NULL,
 before_hash text,
 after_hash text,
 outcome text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,actor_id) REFERENCES principals(tenant_id,id)
);
CREATE TABLE outbox_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 event_type text NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 delivered_at timestamptz,
 UNIQUE(tenant_id,id)
);

CREATE TABLE agent_plans (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 plan_hash text NOT NULL,
 state text NOT NULL,
 steps jsonb NOT NULL CHECK(jsonb_typeof(steps)='array'),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,principal_id) REFERENCES principals(tenant_id,id)
);
CREATE TABLE agent_approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 plan_id uuid NOT NULL,
 approved_by uuid NOT NULL,
 plan_hash text NOT NULL,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,plan_id) REFERENCES agent_plans(tenant_id,id),
 FOREIGN KEY(tenant_id,approved_by) REFERENCES principals(tenant_id,id)
);
CREATE TABLE agent_executions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 plan_id uuid NOT NULL,
 state text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,plan_id) REFERENCES agent_plans(tenant_id,id)
);
CREATE TABLE agent_execution_steps (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 execution_id uuid NOT NULL,
 step_number integer NOT NULL CHECK(step_number>=0),
 capability text NOT NULL,
 state text NOT NULL,
 result jsonb NOT NULL DEFAULT '{}'::jsonb,
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,execution_id,step_number),
 FOREIGN KEY(tenant_id,execution_id) REFERENCES agent_executions(tenant_id,id)
);

CREATE INDEX objects_tenant_type_idx ON objects(tenant_id,type_id,created_at,id) WHERE deleted_at IS NULL;
CREATE INDEX object_relations_source_idx ON object_relations(tenant_id,source_id);
CREATE INDEX object_relations_target_idx ON object_relations(tenant_id,target_id);
CREATE INDEX grants_tenant_role_idx ON grants(tenant_id,role_id);
CREATE INDEX import_jobs_tenant_state_idx ON import_jobs(tenant_id,state,updated_at);
CREATE INDEX staging_rows_import_disposition_idx ON staging_rows(tenant_id,import_id,validation_status);
CREATE INDEX audit_events_tenant_time_idx ON audit_events(tenant_id,created_at DESC);
CREATE INDEX outbox_pending_idx ON outbox_events(created_at,id) WHERE delivered_at IS NULL;

-- Published schema versions are immutable. Publication status may advance to retired.
CREATE OR REPLACE FUNCTION protect_published_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status = 'published' AND
   (NEW.key IS DISTINCT FROM OLD.key OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.schema_json IS DISTINCT FROM OLD.schema_json OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)
 THEN RAISE EXCEPTION 'Published object type versions are immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_published_type_t BEFORE UPDATE ON object_types
 FOR EACH ROW EXECUTE FUNCTION protect_published_type();

-- RLS is defense in depth. API/worker must additionally authorize resource capabilities.
-- FORCE RLS avoids accidental owner bypass. Migration role must remain separate from runtime roles.
DO $$
DECLARE tab text;
BEGIN
 FOREACH tab IN ARRAY ARRAY[
  'principals','roles','memberships','grants','object_types','objects','relation_types',
  'object_relations','source_artifacts','import_jobs','mapping_revisions','staging_rows',
  'import_batches','audit_events','outbox_events','agent_plans','agent_approvals',
  'agent_executions','agent_execution_steps'
 ] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format(
   'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
   tab
  );
 END LOOP;
END $$;
COMMIT;

-- FOLLOW-UP REQUIREMENTS BEFORE EXTERNAL DATA:
-- 1. Create constrained runtime DB role, revoke direct table writes outside repositories.
-- 2. Enforce relation endpoint object TYPES and cardinality in transaction/locking protocol.
-- 3. Add durable idempotency ledger and approval-to-mapping immutable FK/metadata.
-- 4. Add field-level source provenance tables and privacy deletion/retention workflow.
-- 5. Ensure append-only audit restriction, privilege and migration-role review.
-- 6. Test RLS under app runtime credentials, including missing tenant context.
