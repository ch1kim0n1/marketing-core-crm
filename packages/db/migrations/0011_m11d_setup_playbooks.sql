-- Business Core 0011: M11d one-click setup runs and playbooks.
-- Requires 0001-0010. Every tenant table has tenant RLS; the setup queue holds ids only.
BEGIN;

-- One run groups the imports of a "Set up my CRM" click. items is an array of
-- {import_id, label, source, status, reasons, records}; the orchestrator keeps it current.
CREATE TABLE setup_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 created_by uuid NOT NULL,
 state text NOT NULL DEFAULT 'RUNNING' CHECK (state IN ('RUNNING','NEEDS_REVIEW','DONE','FAILED','UNDONE')),
 items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 10),
 summary jsonb CHECK (summary IS NULL OR jsonb_typeof(summary) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 undone_at timestamptz,
 undone_by uuid,
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, created_by) REFERENCES principals(tenant_id, id),
 FOREIGN KEY (tenant_id, undone_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE setup_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE setup_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON setup_runs
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE INDEX setup_runs_recent_idx ON setup_runs (tenant_id, created_at DESC);

-- Which imports belong to which run, so an import joins at most one run that is still going.
CREATE TABLE setup_run_imports (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 run_id uuid NOT NULL,
 import_id uuid NOT NULL,
 PRIMARY KEY (tenant_id, import_id),
 FOREIGN KEY (tenant_id, run_id) REFERENCES setup_runs(tenant_id, id) ON DELETE CASCADE,
 FOREIGN KEY (tenant_id, import_id) REFERENCES import_jobs(tenant_id, id)
);
ALTER TABLE setup_run_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE setup_run_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON setup_run_imports
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE worker_private.setup_queue (
 run_id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL,
 principal_id uuid NOT NULL,
 available_at timestamptz NOT NULL DEFAULT now(),
 locked_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX setup_queue_available ON worker_private.setup_queue (available_at);

-- Playbooks: reusable checklists. key is stable per workspace; starter ones come from code.
CREATE TABLE playbooks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9-]{1,59}$'),
 title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
 description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
 applies_to text CHECK (applies_to IS NULL OR applies_to IN ('contact','company','deal','campaign')),
 steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 20),
 source text NOT NULL CHECK (source IN ('starter','custom')),
 archived_at timestamptz,
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (tenant_id, id),
 UNIQUE (tenant_id, key),
 FOREIGN KEY (tenant_id, created_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON playbooks
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- progress is an array of {done, done_by, done_at} aligned with the playbook's steps at start time;
-- steps_snapshot keeps the step texts so later edits do not change a run that already started.
CREATE TABLE playbook_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 playbook_id uuid NOT NULL,
 object_id uuid NOT NULL,
 state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','DONE','CANCELLED')),
 steps_snapshot jsonb NOT NULL CHECK (jsonb_typeof(steps_snapshot) = 'array'),
 progress jsonb NOT NULL CHECK (jsonb_typeof(progress) = 'array'),
 started_by uuid NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 due_at timestamptz,
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, playbook_id) REFERENCES playbooks(tenant_id, id),
 FOREIGN KEY (tenant_id, object_id) REFERENCES objects(tenant_id, id),
 FOREIGN KEY (tenant_id, started_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE playbook_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE playbook_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON playbook_runs
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE UNIQUE INDEX playbook_runs_open_idx ON playbook_runs (tenant_id, playbook_id, object_id) WHERE state = 'OPEN';
CREATE INDEX playbook_runs_object_idx ON playbook_runs (tenant_id, object_id, started_at DESC);
CREATE INDEX playbook_runs_state_idx ON playbook_runs (tenant_id, state, started_at DESC);

-- purge_tenant (0008, 0010) also clears the setup work queue. Same function, one more DELETE.
CREATE OR REPLACE FUNCTION public.purge_tenant(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
 v_pending text[];
 v_progress boolean;
 v_total integer := 0;
 v_rows integer;
 t text;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = p_tenant AND status = 'deleted' AND purge_after <= now()) THEN
  RAISE EXCEPTION 'tenant % is not due for purge', p_tenant;
 END IF;
 PERFORM set_config('app.tenant_id', p_tenant::text, true);
 PERFORM set_config('app.audit_retention', 'on', true);
 SELECT array_agg(c.table_name::text ORDER BY c.table_name) INTO v_pending
 FROM information_schema.columns c
 JOIN information_schema.tables tb
   ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
 WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id';
 DELETE FROM worker_private.import_queue WHERE tenant_id = p_tenant;
 DELETE FROM worker_private.webhook_queue WHERE tenant_id = p_tenant;
 DELETE FROM worker_private.connector_queue WHERE tenant_id = p_tenant;
 DELETE FROM worker_private.setup_queue WHERE tenant_id = p_tenant;
 LOOP
  v_progress := false;
  FOREACH t IN ARRAY v_pending LOOP
   BEGIN
    EXECUTE format('DELETE FROM public.%I WHERE tenant_id = $1', t) USING p_tenant;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
    v_pending := array_remove(v_pending, t);
    v_progress := true;
   EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  END LOOP;
  EXIT WHEN coalesce(cardinality(v_pending), 0) = 0;
  IF NOT v_progress THEN RAISE EXCEPTION 'purge_tenant blocked on %', v_pending; END IF;
 END LOOP;
 DELETE FROM public.tenants WHERE id = p_tenant;
 PERFORM set_config('app.tenant_id', '', true);
 PERFORM set_config('app.audit_retention', '', true);
 RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION public.purge_tenant(uuid) FROM PUBLIC;

COMMIT;
