# Database migration contract

0001_initial.sql, 0002_integrity_and_approvals.sql and 0003_workspace_directory.sql are proposed sequential migrations for PostgreSQL 16+, NOT executed or verified on a running database. 0001 supplies core tenant, role, domain, relation, import, audit, outbox and agent tables. 0002 adds compiled plans, validation, approval, field lineage, idempotency, relation cardinality checks and audit append-only enforcement. 0003 adds a locked-down global identity-to-workspace lookup index, membership sync trigger, and tenant-scoped invitations. The auth resolver DB role and any existing-data backfill require explicit provisioning.

## Before use
- Pin migration runner; review/apply on empty database and prior-release snapshot in CI.
- Provision separate migration/runtime roles. Runtime must not own tables or have BYPASSRLS, SUPERUSER, or policy-change privileges.
- Set trusted tenant context only inside a DB transaction, for example: BEGIN; SET LOCAL app.tenant_id = 'verified-uuid'; ...; COMMIT; never from arbitrary user input.
- Validate that 0002 fully addresses the follow-up constraints named in 0001; gaps in concurrency or privilege checks remain blockers, not implicit success.
- Data-model names in engineering/canonical-contracts.md are authoritative for requested application work.
- **This migration is not production-ready until the listed follow-up controls and DB tests are complete.**

## Acceptance
Migrate clean DB, create tenants A and B, verify all per-tenant tables deny missing/wrong context, check cross-tenant composite FK violations, test published schema immutability, simulate DB migration failure, verify backup restore and ensure down migrations are not used to reverse destructive changes.
