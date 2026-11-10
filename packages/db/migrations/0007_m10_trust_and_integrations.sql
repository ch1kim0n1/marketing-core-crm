-- Business Core 0007: M10 record history, API keys, webhooks and workspace settings.
-- Requires 0001-0006. Every tenant table has tenant RLS; cross-tenant lookups go through
-- narrow private tables (auth_private for API keys, worker_private for webhook work ids).
BEGIN;

-- Full snapshot per object version. Field history is the diff of consecutive snapshots.
CREATE TABLE object_versions (
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 object_id uuid NOT NULL,
 version bigint NOT NULL CHECK (version > 0),
 data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
 change text NOT NULL CHECK (change IN ('created','updated','archived','restored','snapshot')),
 actor_id uuid,
 request_id text,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, object_id, version),
 FOREIGN KEY (tenant_id, object_id) REFERENCES objects(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE object_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE object_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON object_versions
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Records that existed before this migration get one snapshot of their current state.
INSERT INTO object_versions (tenant_id, object_id, version, data, change, created_at)
SELECT tenant_id, id, version, data, 'snapshot', updated_at FROM objects
ON CONFLICT DO NOTHING;

-- Customer API keys. The secret is never stored, only its sha256.
CREATE TABLE api_keys (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 principal_id uuid NOT NULL,
 key_id text NOT NULL UNIQUE CHECK (key_id ~ '^[a-f0-9]{16}$'),
 secret_sha256 text NOT NULL CHECK (secret_sha256 ~ '^[a-f0-9]{64}$'),
 name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
 scope text NOT NULL CHECK (scope IN ('read','write')),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz,
 revoked_at timestamptz,
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, principal_id) REFERENCES principals(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Narrow lookup for the resolver role, maintained by a fixed-search-path trigger
-- (same pattern as auth_private.workspace_directory in 0003).
CREATE TABLE auth_private.api_key_directory (
 key_id text PRIMARY KEY,
 tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
 principal_id uuid NOT NULL,
 secret_sha256 text NOT NULL,
 scope text NOT NULL,
 revoked_at timestamptz
);
REVOKE ALL ON auth_private.api_key_directory FROM PUBLIC;

CREATE OR REPLACE FUNCTION auth_private.sync_api_key_directory()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, auth_private
AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  DELETE FROM auth_private.api_key_directory WHERE key_id = OLD.key_id;
  RETURN NULL;
 END IF;
 INSERT INTO auth_private.api_key_directory (key_id, tenant_id, principal_id, secret_sha256, scope, revoked_at)
 VALUES (NEW.key_id, NEW.tenant_id, NEW.principal_id, NEW.secret_sha256, NEW.scope, NEW.revoked_at)
 ON CONFLICT (key_id) DO UPDATE SET revoked_at = EXCLUDED.revoked_at;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION auth_private.sync_api_key_directory() FROM PUBLIC;
CREATE TRIGGER sync_api_key_directory_t
 AFTER INSERT OR UPDATE OF revoked_at OR DELETE ON public.api_keys
 FOR EACH ROW EXECUTE FUNCTION auth_private.sync_api_key_directory();

-- Outgoing webhooks. signing_secret_sealed is AES-256-GCM sealed by @bc/domain sealSecret.
CREATE TABLE webhook_endpoints (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 url text NOT NULL CHECK (char_length(url) BETWEEN 8 AND 2048),
 event_types text[] NOT NULL CHECK (cardinality(event_types) BETWEEN 1 AND 20),
 signing_secret_sealed text NOT NULL,
 active boolean NOT NULL DEFAULT true,
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, created_by) REFERENCES principals(tenant_id, id)
);
ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_endpoints
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE TABLE webhook_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 endpoint_id uuid NOT NULL,
 event_type text NOT NULL,
 payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 last_http_status integer,
 last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 64),
 created_at timestamptz NOT NULL DEFAULT now(),
 delivered_at timestamptz,
 UNIQUE (tenant_id, id),
 FOREIGN KEY (tenant_id, endpoint_id) REFERENCES webhook_endpoints(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_deliveries
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (tenant_id, endpoint_id, created_at DESC);

-- Work ids for the dispatcher, claimable across tenants. Ids only, never payloads.
CREATE TABLE worker_private.webhook_queue (
 delivery_id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL,
 principal_id uuid NOT NULL,
 available_at timestamptz NOT NULL DEFAULT now(),
 locked_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_queue_available ON worker_private.webhook_queue (available_at);

-- Fan an outbox event out to the matching active endpoints of the same tenant. Runs as the
-- inserting role inside its tenant transaction, so RLS limits it to that tenant's endpoints.
CREATE OR REPLACE FUNCTION public.enqueue_webhook_deliveries()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, worker_private
AS $$
BEGIN
 WITH created AS (
  INSERT INTO public.webhook_deliveries (tenant_id, endpoint_id, event_type, payload)
  SELECT e.tenant_id, e.id, NEW.event_type,
         jsonb_build_object('event_id', NEW.id, 'occurred_at', NEW.created_at, 'data', NEW.payload)
  FROM public.webhook_endpoints e
  WHERE e.tenant_id = NEW.tenant_id AND e.active AND NEW.event_type = ANY (e.event_types)
  RETURNING id, tenant_id, endpoint_id
 )
 INSERT INTO worker_private.webhook_queue (delivery_id, tenant_id, principal_id)
 SELECT c.id, c.tenant_id, e.created_by
 FROM created c JOIN public.webhook_endpoints e ON e.tenant_id = c.tenant_id AND e.id = c.endpoint_id;
 RETURN NULL;
END $$;
CREATE TRIGGER enqueue_webhook_deliveries_t
 AFTER INSERT ON public.outbox_events
 FOR EACH ROW EXECUTE FUNCTION public.enqueue_webhook_deliveries();

-- One row per workspace. model_key_sealed is AES-256-GCM sealed; only last4 is ever shown.
CREATE TABLE workspace_settings (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
 model_provider text CHECK (model_provider IN ('openai')),
 model_name text CHECK (model_name IS NULL OR char_length(model_name) BETWEEN 1 AND 100),
 model_key_sealed text,
 model_key_last4 text CHECK (model_key_last4 IS NULL OR char_length(model_key_last4) = 4),
 updated_by uuid,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((model_key_sealed IS NULL) = (model_provider IS NULL))
);
ALTER TABLE workspace_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspace_settings
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
