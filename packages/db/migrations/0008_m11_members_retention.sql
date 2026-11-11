-- Business Core 0008: M11 members and roles, invitations by link, workspace deletion, retention, AI settings.
-- Requires 0001-0007. Tenant tables keep tenant RLS; cross-tenant lookups use narrow private tables.
BEGIN;

-- 1. Workspace lifecycle. A deleted workspace is unreachable at once and purged after 30 days.
ALTER TABLE tenants ADD COLUMN deleted_at timestamptz;
ALTER TABLE tenants ADD COLUMN purge_after timestamptz;
DO $$
DECLARE c text;
BEGIN
 FOR c IN SELECT conname FROM pg_constraint
          WHERE conrelid = 'public.tenants'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%status%' LOOP
  EXECUTE format('ALTER TABLE public.tenants DROP CONSTRAINT %I', c);
 END LOOP;
END $$;
ALTER TABLE tenants ADD CONSTRAINT tenants_status_check CHECK (status IN ('active','suspended','deleted'));
ALTER TABLE tenants ADD CONSTRAINT tenants_deleted_check
 CHECK ((status = 'deleted') = (deleted_at IS NOT NULL AND purge_after IS NOT NULL));
CREATE INDEX tenants_purge_idx ON tenants (purge_after) WHERE status = 'deleted';

-- 2. Standard roles. Single source of truth for new workspaces (called by provisioning) and for the
-- backfill below. Idempotent. Runs inside the caller's tenant context (app.tenant_id must be set).
-- owner: '*' (every capability, including workspace:owner). admin: every capability except
-- workspace:owner. member: work with records and imports. viewer: read records only.
CREATE OR REPLACE FUNCTION public.seed_standard_roles(p_tenant uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
 v_role text;
 v_role_id uuid;
 v_cap text;
 v_caps text[];
BEGIN
 FOREACH v_role IN ARRAY ARRAY['owner','admin','member','viewer'] LOOP
  INSERT INTO public.roles (tenant_id, name) VALUES (p_tenant, v_role) ON CONFLICT (tenant_id, name) DO NOTHING;
  SELECT id INTO v_role_id FROM public.roles WHERE tenant_id = p_tenant AND name = v_role;
  v_caps := CASE v_role
   WHEN 'owner' THEN ARRAY['*']
   WHEN 'admin' THEN ARRAY['schema:write','object:read','object:create','object:update','object:archive','relation:create',
                           'import:create','import:approve','import:execute','audit:read','agent:plan','agent:execute','workspace:admin']
   WHEN 'member' THEN ARRAY['object:read','object:create','object:update','object:archive','relation:create',
                            'import:create','import:approve','import:execute','agent:plan']
   ELSE ARRAY['object:read'] END;
  FOREACH v_cap IN ARRAY v_caps LOOP
   INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
   SELECT p_tenant, v_role_id, v_cap, '*'
   WHERE NOT EXISTS (SELECT 1 FROM public.grants WHERE tenant_id = p_tenant AND role_id = v_role_id AND capability = v_cap);
  END LOOP;
 END LOOP;
END $$;

DO $$
DECLARE t uuid;
BEGIN
 FOR t IN SELECT id FROM public.tenants LOOP
  PERFORM set_config('app.tenant_id', t::text, true);
  PERFORM public.seed_standard_roles(t);
 END LOOP;
 PERFORM set_config('app.tenant_id', '', true);
END $$;

-- 3. Invitations by link. No email is sent; the creator copies the link. revoked_at ends a pending invitation.
ALTER TABLE workspace_invitations ADD COLUMN revoked_at timestamptz;
CREATE UNIQUE INDEX workspace_invitations_pending_email
 ON workspace_invitations (tenant_id, email_normalized) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Narrow lookup for the resolver role: token hash to tenant. Same pattern as api_key_directory.
CREATE TABLE auth_private.invitation_directory (
 token_sha256 text PRIMARY KEY,
 tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
 invitation_id uuid NOT NULL,
 expires_at timestamptz NOT NULL,
 closed boolean NOT NULL DEFAULT false
);
REVOKE ALL ON auth_private.invitation_directory FROM PUBLIC;

CREATE OR REPLACE FUNCTION auth_private.sync_invitation_directory()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, auth_private
AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  DELETE FROM auth_private.invitation_directory WHERE token_sha256 = OLD.token_sha256;
  RETURN NULL;
 END IF;
 INSERT INTO auth_private.invitation_directory (token_sha256, tenant_id, invitation_id, expires_at, closed)
 VALUES (NEW.token_sha256, NEW.tenant_id, NEW.id, NEW.expires_at, NEW.accepted_at IS NOT NULL OR NEW.revoked_at IS NOT NULL)
 ON CONFLICT (token_sha256) DO UPDATE SET closed = EXCLUDED.closed, expires_at = EXCLUDED.expires_at;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION auth_private.sync_invitation_directory() FROM PUBLIC;
CREATE TRIGGER sync_invitation_directory_t
 AFTER INSERT OR UPDATE OF accepted_at, revoked_at, expires_at OR DELETE ON public.workspace_invitations
 FOR EACH ROW EXECUTE FUNCTION auth_private.sync_invitation_directory();
INSERT INTO auth_private.invitation_directory (token_sha256, tenant_id, invitation_id, expires_at, closed)
SELECT token_sha256, tenant_id, id, expires_at, accepted_at IS NOT NULL OR revoked_at IS NOT NULL FROM workspace_invitations
ON CONFLICT DO NOTHING;

-- 4. AI settings and the consent record for a workspace's own model key.
ALTER TABLE workspace_settings ADD COLUMN ai_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE workspace_settings ADD COLUMN model_terms_accepted_at timestamptz;
ALTER TABLE workspace_settings ADD COLUMN model_terms_accepted_by uuid;

-- 5. Retention. Uploaded files older than the retention window are removed from storage by the worker.
ALTER TABLE source_artifacts ADD COLUMN purged_at timestamptz;
CREATE INDEX source_artifacts_retention_idx ON source_artifacts (created_at) WHERE purged_at IS NULL;

-- Note: the migration runner drops lines that are only BEGIN, COMMIT, END or ROLLBACK, so a lone END; is
-- written on the same line as other text inside function bodies.
-- 6. Purge one deleted workspace. Run by the migrator role (owner) from the worker. Deletes every row of
-- every public table that has a tenant_id column, retrying tables blocked by foreign keys until all are
-- gone, then the queue rows and the tenant itself. New tenant tables are covered automatically; a table
-- cycle makes it raise instead of leaving a half-deleted workspace (the whole call is one transaction).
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

-- 7. Audit retention. The audit table stays append-only for every normal path: updates are always refused
-- and deletes are refused unless the owner role sets app.audit_retention to on inside its own transaction
-- (public.purge_tenant and the retention job do). The runtime role has no DELETE grant on audit_events,
-- so setting the flag as that role still cannot delete anything.
CREATE OR REPLACE FUNCTION reject_audit_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' AND coalesce(current_setting('app.audit_retention', true), '') = 'on' THEN
  RETURN OLD;
 END IF;
 RAISE EXCEPTION 'audit_events is append-only';
END $$;

COMMIT;
