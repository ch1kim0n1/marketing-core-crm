-- Business Core 0003: private workspace discovery index and invitations
-- PROPOSED/UNEXECUTED, after 0001 and 0002. Runtime role must NOT read auth_private.
BEGIN;
CREATE SCHEMA IF NOT EXISTS auth_private;
REVOKE ALL ON SCHEMA auth_private FROM PUBLIC;

-- This table intentionally has no tenant RLS: it is a narrow identity-to-tenant lookup.
-- Database ACLs must restrict access to the separate AuthResolver identity.
CREATE TABLE auth_private.workspace_directory (
 identity_key text NOT NULL,
 tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
 principal_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(identity_key,tenant_id),
 FOREIGN KEY(tenant_id,principal_id) REFERENCES public.principals(tenant_id,id) ON DELETE CASCADE
);
REVOKE ALL ON auth_private.workspace_directory FROM PUBLIC;
CREATE INDEX workspace_directory_tenant_idx ON auth_private.workspace_directory(tenant_id);

-- Trigger is defined with a fixed search_path to prevent object spoofing.
-- A privileged migration-owned function maintains only the narrow index.
CREATE OR REPLACE FUNCTION auth_private.sync_membership_directory()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, auth_private
AS $$
DECLARE v_identity text;
BEGIN
 IF TG_OP='INSERT' THEN
  SELECT subject INTO v_identity FROM public.principals
  WHERE tenant_id=NEW.tenant_id AND id=NEW.principal_id;
  IF v_identity IS NULL THEN RAISE EXCEPTION 'Missing principal for membership'; END IF;
  INSERT INTO auth_private.workspace_directory(identity_key,tenant_id,principal_id)
  VALUES(v_identity, NEW.tenant_id, NEW.principal_id)
  ON CONFLICT(identity_key,tenant_id) DO NOTHING;
 ELSIF TG_OP='DELETE' THEN
  IF NOT EXISTS (
   SELECT 1 FROM public.memberships m
   WHERE m.tenant_id=OLD.tenant_id AND m.principal_id=OLD.principal_id
  ) THEN
   DELETE FROM auth_private.workspace_directory
   WHERE tenant_id=OLD.tenant_id AND principal_id=OLD.principal_id;
  END IF;
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION auth_private.sync_membership_directory() FROM PUBLIC;
CREATE TRIGGER sync_membership_directory_t
 AFTER INSERT OR DELETE ON public.memberships
 FOR EACH ROW EXECUTE FUNCTION auth_private.sync_membership_directory();

CREATE TABLE workspace_invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 role_id uuid NOT NULL,
 email_normalized text NOT NULL,
 token_sha256 text NOT NULL CHECK(token_sha256 ~ '^[a-f0-9]{64}$'),
 created_by uuid NOT NULL,
 expires_at timestamptz NOT NULL,
 accepted_at timestamptz,
 accepted_by uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,token_sha256),
 FOREIGN KEY(tenant_id,role_id) REFERENCES roles(tenant_id,id),
 FOREIGN KEY(tenant_id,created_by) REFERENCES principals(tenant_id,id),
 FOREIGN KEY(tenant_id,accepted_by) REFERENCES principals(tenant_id,id)
);
CREATE INDEX workspace_invitations_expiry_idx ON workspace_invitations(tenant_id,expires_at);
ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspace_invitations
 USING(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=NULLIF(current_setting('app.tenant_id',true),'')::uuid);

COMMIT;

-- DBA/ops must provision a dedicated AuthResolver DB role and grant ONLY:
-- GRANT USAGE ON SCHEMA auth_private TO <auth_resolver_role>;
-- GRANT SELECT ON auth_private.workspace_directory TO <auth_resolver_role>;
-- That role MUST NOT have BYPASSRLS or domain table grants.
-- Existing membership rows require an explicit controlled index backfill;
-- do NOT assume trigger creation backfills earlier data.
-- Add tests for membership role changes, directory lookup staleness, and
-- identity_key migration; do not update principals.subject without reindex.
