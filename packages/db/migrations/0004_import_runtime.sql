-- Business Core 0004: import runtime (M3)
-- Requires 0001-0003. Adds job metadata, relation intents, one-object-per-row
-- lineage guard and a cross-tenant work queue that holds IDs only.
BEGIN;

-- Profile summary, warnings, acknowledgements, prior import link, failure error.
ALTER TABLE import_jobs
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(metadata) = 'object');

CREATE INDEX source_artifacts_tenant_sha256 ON source_artifacts (tenant_id, sha256);

-- A staging row produces at most one object. Retries after an unknown commit
-- outcome hit this constraint instead of creating a duplicate.
CREATE UNIQUE INDEX source_row_lineage_one_object_per_row
  ON source_row_lineage (tenant_id, staging_row_id);

-- Relation intents are accounted separately from rows (F04).
CREATE TABLE staging_relation_intents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 import_id uuid NOT NULL,
 staging_row_id uuid NOT NULL,
 relation_type_key text NOT NULL,
 target_type_key text NOT NULL,
 lookup_field text NOT NULL,
 lookup_value text NOT NULL,
 on_missing text NOT NULL CHECK (on_missing IN ('quarantine','reject')),
 status text NOT NULL DEFAULT 'PENDING'
   CHECK (status IN ('PENDING','RESOLVED','QUARANTINED','REJECTED')),
 relation_id uuid,
 error_code text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (tenant_id, id),
 UNIQUE (tenant_id, staging_row_id, relation_type_key),
 FOREIGN KEY (tenant_id, import_id) REFERENCES import_jobs(tenant_id, id),
 FOREIGN KEY (tenant_id, staging_row_id) REFERENCES staging_rows(tenant_id, id),
 FOREIGN KEY (tenant_id, relation_id) REFERENCES object_relations(tenant_id, id)
);
ALTER TABLE staging_relation_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging_relation_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging_relation_intents
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Work queue for the import worker. It must be readable across tenants so the
-- worker can claim work, so it holds IDs and task names only, never row data.
-- Every effect happens inside a tenant transaction opened with the job's tenant.
CREATE SCHEMA worker_private;
CREATE TABLE worker_private.import_queue (
 import_id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL,
 task text NOT NULL CHECK (task IN ('profile','validate','execute','cancel')),
 principal_id uuid NOT NULL,
 correlation_id text NOT NULL,
 available_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 locked_until timestamptz,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX import_queue_available ON worker_private.import_queue (available_at);

COMMIT;
