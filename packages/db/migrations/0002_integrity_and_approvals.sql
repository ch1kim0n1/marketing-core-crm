-- Business Core 0002: integrity, approvals and provenance
-- PROPOSED, UNEXECUTED; requires 0001_initial.sql. Do not deploy without CI review.
BEGIN;

CREATE TABLE compiled_import_plans (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 mapping_revision_id uuid NOT NULL,
 compiler_version text NOT NULL,
 compiled_sha256 text NOT NULL CHECK (compiled_sha256 ~ '^[a-f0-9]{64}$'),
 artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
 target_type_id uuid NOT NULL,
 compiled_json jsonb NOT NULL CHECK(jsonb_typeof(compiled_json)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,mapping_revision_id) REFERENCES mapping_revisions(tenant_id,id),
 FOREIGN KEY(tenant_id,target_type_id) REFERENCES object_types(tenant_id,id)
);
CREATE TABLE import_validation_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 compiled_plan_id uuid NOT NULL,
 validation_sha256 text NOT NULL CHECK (validation_sha256 ~ '^[a-f0-9]{64}$'),
 status text NOT NULL CHECK (status IN ('VALID','FAILED','WARNINGS')),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,compiled_plan_id) REFERENCES compiled_import_plans(tenant_id,id)
);
CREATE TABLE import_approvals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 compiled_plan_id uuid NOT NULL,
 validation_run_id uuid NOT NULL,
 approved_by uuid NOT NULL,
 approval_token_sha256 text NOT NULL CHECK(approval_token_sha256 ~ '^[a-f0-9]{64}$'),
 mapping_sha256 text NOT NULL CHECK(mapping_sha256 ~ '^[a-f0-9]{64}$'),
 validation_sha256 text NOT NULL CHECK(validation_sha256 ~ '^[a-f0-9]{64}$'),
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,approval_token_sha256),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,compiled_plan_id) REFERENCES compiled_import_plans(tenant_id,id),
 FOREIGN KEY(tenant_id,validation_run_id) REFERENCES import_validation_runs(tenant_id,id),
 FOREIGN KEY(tenant_id,approved_by) REFERENCES principals(tenant_id,id)
);
CREATE TABLE source_row_lineage (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 staging_row_id uuid NOT NULL,
 object_id uuid NOT NULL,
 mapping_revision_id uuid NOT NULL,
 field_sources jsonb NOT NULL CHECK(jsonb_typeof(field_sources)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,import_id,staging_row_id,object_id),
 FOREIGN KEY(tenant_id,import_id) REFERENCES import_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,staging_row_id) REFERENCES staging_rows(tenant_id,id),
 FOREIGN KEY(tenant_id,object_id) REFERENCES objects(tenant_id,id),
 FOREIGN KEY(tenant_id,mapping_revision_id) REFERENCES mapping_revisions(tenant_id,id)
);
CREATE TABLE idempotency_keys (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 operation text NOT NULL,
 idempotency_key text NOT NULL,
 payload_sha256 text NOT NULL CHECK(payload_sha256 ~ '^[a-f0-9]{64}$'),
 response_code integer,
 response_body jsonb,
 state text NOT NULL CHECK (state IN ('PENDING','COMPLETED','FAILED')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,principal_id,operation,idempotency_key),
 FOREIGN KEY(tenant_id,principal_id) REFERENCES principals(tenant_id,id)
);

CREATE INDEX compiled_import_plans_import_idx ON compiled_import_plans(tenant_id,import_id,created_at DESC);
CREATE INDEX import_approvals_import_idx ON import_approvals(tenant_id,import_id,expires_at DESC);
CREATE INDEX lineage_object_idx ON source_row_lineage(tenant_id,object_id);
CREATE INDEX idempotency_expiry_idx ON idempotency_keys(tenant_id,expires_at);

-- Domain relationship checks. Serialize writes by relation type per tenant for an
-- MVP-correct cardinality check; benchmark/replace with granular lock scheme if needed.
CREATE OR REPLACE FUNCTION enforce_relation_type_and_cardinality()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 rel record; actual_source uuid; actual_target uuid; conflicts integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.relation_type_id::text, 0));
 SELECT source_type_id,target_type_id,cardinality INTO rel
 FROM relation_types WHERE tenant_id=NEW.tenant_id AND id=NEW.relation_type_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Missing relation type'; END IF;

 SELECT type_id INTO actual_source FROM objects
 WHERE tenant_id=NEW.tenant_id AND id=NEW.source_id AND deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Missing/archived source object'; END IF;
 SELECT type_id INTO actual_target FROM objects
 WHERE tenant_id=NEW.tenant_id AND id=NEW.target_id AND deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Missing/archived target object'; END IF;
 IF actual_source <> rel.source_type_id OR actual_target <> rel.target_type_id THEN
   RAISE EXCEPTION 'Relation endpoint type mismatch';
 END IF;
 IF rel.cardinality IN ('one_to_one','many_to_one') THEN
  SELECT count(*) INTO conflicts FROM object_relations
  WHERE tenant_id=NEW.tenant_id AND relation_type_id=NEW.relation_type_id
   AND source_id=NEW.source_id AND id<>NEW.id;
  IF conflicts>0 THEN RAISE EXCEPTION 'Relation source cardinality exceeded'; END IF;
 END IF;
 IF rel.cardinality IN ('one_to_one','one_to_many') THEN
  SELECT count(*) INTO conflicts FROM object_relations
  WHERE tenant_id=NEW.tenant_id AND relation_type_id=NEW.relation_type_id
   AND target_id=NEW.target_id AND id<>NEW.id;
  IF conflicts>0 THEN RAISE EXCEPTION 'Relation target cardinality exceeded'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER enforce_relation_constraints_t
 BEFORE INSERT OR UPDATE ON object_relations
 FOR EACH ROW EXECUTE FUNCTION enforce_relation_type_and_cardinality();

-- Audit cannot be rewritten through normal runtime tables. Retention/delete flows
-- require a separately authorized maintenance migration and recorded incident/policy.
CREATE OR REPLACE FUNCTION reject_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'audit_events is append-only';
END $$;
CREATE TRIGGER audit_append_only_t
 BEFORE UPDATE OR DELETE ON audit_events
 FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

DO $$
DECLARE tab text;
BEGIN
 FOREACH tab IN ARRAY ARRAY[
  'compiled_import_plans','import_validation_runs','import_approvals',
  'source_row_lineage','idempotency_keys'
 ] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format(
   'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
   tab);
 END LOOP;
END $$;

COMMIT;
-- Application execution MUST verify approval's actor/tenant/manifest/source/schema
-- hashes and expiry in a transaction, and recheck membership/permissions.
-- Composite FKs enforce tenancy; they do not assert all logical references share
-- the same import job. Validate import/plan/validation ancestry in service logic.
