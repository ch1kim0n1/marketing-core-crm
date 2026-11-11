-- Business Core 0010: M11c read-only connectors (HubSpot, Pipedrive) and readiness snapshots.
-- Requires 0001-0009. Every tenant table has tenant RLS; the worker queue holds ids only.
BEGIN;

-- One connection per provider per workspace. Tokens are sealed with @bc/domain sealSecret (purpose connector_token).
CREATE TABLE connector_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 provider text NOT NULL CHECK (provider IN ('hubspot','pipedrive')),
 status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','error','disconnected')),
 display_name text CHECK (display_name IS NULL OR char_length(display_name) <= 120),
 scopes text[] NOT NULL DEFAULT '{}',
 access_token_sealed text,
 refresh_token_sealed text,
 token_expires_at timestamptz,
 api_base text CHECK (api_base IS NULL OR char_length(api_base) <= 200),
 connected_by uuid NOT NULL,
 connected_at timestamptz NOT NULL DEFAULT now(),
 last_sync_at timestamptz,
 last_sync_status text CHECK (last_sync_status IS NULL OR last_sync_status IN ('DONE','FAILED')),
 last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 200),
 UNIQUE (tenant_id, id),
 UNIQUE (tenant_id, provider),
 FOREIGN KEY (tenant_id, connected_by) REFERENCES principals(tenant_id, id),
 CHECK (status = 'disconnected' OR access_token_sealed IS NOT NULL)
);
ALTER TABLE connector_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_accounts
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Single-use OAuth state: only the sha256 is stored. Bound to the person who started the connection.
CREATE TABLE connector_oauth_states (
 state_sha256 text PRIMARY KEY CHECK (state_sha256 ~ '^[a-f0-9]{64}$'),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 provider text NOT NULL CHECK (provider IN ('hubspot','pipedrive')),
 expires_at timestamptz NOT NULL,
 used_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (tenant_id, principal_id) REFERENCES principals(tenant_id, id)
);
ALTER TABLE connector_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_oauth_states
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE connector_sync_runs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 account_id uuid NOT NULL,
 provider text NOT NULL CHECK (provider IN ('hubspot','pipedrive')),
 state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED','RUNNING','DONE','FAILED')),
 requested_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 started_at timestamptz,
 finished_at timestamptz,
 tables jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(tables) = 'object'),
 error text CHECK (error IS NULL OR char_length(error) <= 200),
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, account_id) REFERENCES connector_accounts(tenant_id, id) ON DELETE CASCADE,
 FOREIGN KEY (tenant_id, requested_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE connector_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_sync_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connector_sync_runs
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE INDEX connector_sync_runs_account_idx ON connector_sync_runs (tenant_id, account_id, created_at DESC);
-- At most one active run per account.
CREATE UNIQUE INDEX connector_sync_runs_active_idx ON connector_sync_runs (tenant_id, account_id) WHERE state IN ('QUEUED','RUNNING');

-- Work ids for the connector worker, claimable across tenants. Ids only.
CREATE TABLE worker_private.connector_queue (
 run_id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL,
 principal_id uuid NOT NULL,
 available_at timestamptz NOT NULL DEFAULT now(),
 locked_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX connector_queue_available ON worker_private.connector_queue (available_at);

-- Saved readiness reports so a workspace can see a trend. Only levels and counts, never record values.
CREATE TABLE diagnostic_snapshots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 overall_level integer CHECK (overall_level IS NULL OR overall_level BETWEEN 1 AND 5),
 areas jsonb NOT NULL CHECK (jsonb_typeof(areas) = 'object'),
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, created_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE diagnostic_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE diagnostic_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON diagnostic_snapshots
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE INDEX diagnostic_snapshots_idx ON diagnostic_snapshots (tenant_id, created_at DESC);

-- purge_tenant (0008) also clears the connector work queue. Same function, one more DELETE.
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
