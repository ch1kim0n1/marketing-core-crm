-- Dev/CI least-privilege roles for Business Core (crew contract: db-roles).
-- Applied by `pnpm db:roles:dev` (packages/db/src/dev-roles.ts) AFTER db:migrate,
-- once per database, as a superuser. This file is NOT a migration; it is safe
-- to re-run and it also strips privilege drift on existing roles.
--
-- Roles:
--   bc_migrator  owns schema objects; used by migration tooling.
--   bc_runtime   request/worker DML on public tenant tables. NOSUPERUSER,
--                NOBYPASSRLS, no ownership, no access to auth_private.
--   bc_resolver  USAGE on auth_private plus SELECT on
--                auth_private.workspace_directory only.
--
-- Passwords are applied by the runner from BC_MIGRATOR_PASSWORD,
-- BC_RUNTIME_PASSWORD and BC_RESOLVER_PASSWORD. They are never stored here.

-- Idempotent role creation. The runner re-asserts attributes and passwords
-- with ALTER ROLE on every run.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bc_migrator') THEN
    EXECUTE 'CREATE ROLE bc_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bc_runtime') THEN
    EXECUTE 'CREATE ROLE bc_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bc_resolver') THEN
    EXECUTE 'CREATE ROLE bc_resolver LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION';
  END IF;
END $$;

-- Schema privileges.
GRANT USAGE ON SCHEMA public TO bc_runtime;
GRANT USAGE, CREATE ON SCHEMA public TO bc_migrator;
GRANT USAGE ON SCHEMA auth_private TO bc_resolver;
GRANT USAGE ON SCHEMA auth_private TO bc_migrator;
GRANT USAGE ON SCHEMA worker_private TO bc_runtime;
GRANT USAGE ON SCHEMA worker_private TO bc_migrator;

-- Move schema ownership to bc_migrator so the runtime role never owns tables.
-- Extension member objects are excluded; the public schema itself is not
-- touched (its owner stays pg_database_owner).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS schema_name, c.relname AS object_name, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'auth_private', 'worker_private')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format(
      'ALTER %s %I.%I OWNER TO bc_migrator',
      CASE r.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        ELSE 'TABLE'
      END,
      r.schema_name, r.object_name
    );
  END LOOP;

  FOR r IN
    SELECT n.nspname AS schema_name, p.proname AS object_name,
           pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'auth_private', 'worker_private')
      AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format(
      'ALTER FUNCTION %I.%I(%s) OWNER TO bc_migrator',
      r.schema_name, r.object_name, r.identity_args
    );
  END LOOP;

  EXECUTE 'ALTER SCHEMA auth_private OWNER TO bc_migrator';
  EXECUTE 'ALTER SCHEMA worker_private OWNER TO bc_migrator';
END $$;

-- bc_runtime DML on public tenant tables. audit_events is append-only at the
-- grant level too; outbox_events allows delivered_at updates but no DELETE.
-- tenants has no DELETE. schema_migrations stays migrator-only.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.principals,
  public.roles,
  public.memberships,
  public.grants,
  public.object_types,
  public.relation_types,
  public.objects,
  public.object_relations,
  public.source_artifacts,
  public.import_jobs,
  public.mapping_revisions,
  public.staging_rows,
  public.import_batches,
  public.agent_plans,
  public.agent_approvals,
  public.agent_executions,
  public.agent_execution_steps,
  public.compiled_import_plans,
  public.import_validation_runs,
  public.import_approvals,
  public.source_row_lineage,
  public.idempotency_keys,
  public.workspace_invitations,
  public.staging_relation_intents,
  public.principal_preferences,
  public.object_versions,
  public.api_keys,
  public.webhook_endpoints,
  public.webhook_deliveries,
  public.workspace_settings,
  public.connector_accounts,
  public.connector_oauth_states,
  public.connector_sync_runs,
  public.diagnostic_snapshots,
  public.setup_runs,
  public.setup_run_imports,
  public.playbooks,
  public.playbook_runs
TO bc_runtime;

-- Import work queue: IDs only, claimed across tenants by the worker (0004).
GRANT USAGE ON SCHEMA worker_private TO bc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_private.import_queue TO bc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_private.webhook_queue TO bc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_private.connector_queue TO bc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_private.setup_queue TO bc_runtime;

GRANT SELECT, INSERT, UPDATE ON public.tenants TO bc_runtime;
GRANT SELECT, INSERT ON public.audit_events TO bc_runtime;
GRANT SELECT, INSERT, UPDATE ON public.outbox_events TO bc_runtime;

-- bc_resolver: narrow identity directory lookup only. No public schema grants.
GRANT SELECT ON auth_private.workspace_directory TO bc_resolver;
GRANT SELECT ON auth_private.api_key_directory TO bc_resolver;
GRANT SELECT ON auth_private.invitation_directory TO bc_resolver;

-- Tables created by future bc_migrator migrations inherit runtime DML.
ALTER DEFAULT PRIVILEGES FOR ROLE bc_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bc_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE bc_migrator IN SCHEMA worker_private
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bc_runtime;
