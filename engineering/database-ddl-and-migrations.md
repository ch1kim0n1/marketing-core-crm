# Database schema, migrations and invariants

Status: **proposed source-controlled SQL, not executed or approved**. Owner E1. PostgreSQL 16+.

## Canonical source
- [Vocabulary and table field names](canonical-contracts.md)
- [0001 initial schema](../packages/db/migrations/0001_initial.sql): tenant/principal/roles/grants, object types/records/relations, imports, audit/outbox, agent execution, indexes and RLS.
- [0002 integrity and approvals](../packages/db/migrations/0002_integrity_and_approvals.sql): compiled plans, validation runs, import approvals, per-row lineage, idempotency ledger, relation type/cardinality checks and audit append-only protection.
- [0003 workspace directory](../packages/db/migrations/0003_workspace_directory.sql): private identity-to-workspace index, membership sync trigger and invitations; see [workspace bootstrap](workspace-bootstrap-and-identity-resolution.md).
- [Migration notes](../packages/db/migrations/README.md)
- [Detailed import execution contract](import-determinism-and-recovery.md)

## Invariants and DB/application boundary
1. Every tenant-owned table has `tenant_id` and composite FK checks. RLS is enabled and forced, with fail-closed behavior when `app.tenant_id` is unset. Runtime DB role must not own the schema or have BYPASSRLS.
2. Tenant context is set only from an authenticated/verified workspace selection in a transaction using `SET LOCAL`. Authorization additionally checks capability, record and field scopes.
3. Published object type versions are immutable. Changes create new versions, migration plan and backfill evidence.
4. Objects use server IDs and optimistic `version` preconditions; 409 on stale write; soft delete with explicit relation policy.
5. Domain mutation, append-only audit and transactional outbox happen atomically; consumers dedupe at-least-once deliveries.
6. Mapping/validation/approval and source artifact hashes are immutable; execution reauthorizes before write.
7. Import row lineage is kept for all accepted rows, and rejected rows remain inspectable.
8. Relation cardinality and endpoint types must hold under concurrent writes. Stress test relation insert lock protocol before shipping.

## Required validation before migration merge
Create blank PG16 DB, apply 0001, 0002 then 0003 as migration role, inspect schema with queries, run tenancy/RLS tests as *separate nonprivileged runtime role*, insert A/B object graph, test cross-tenant constraints, test published schema mutation rejection, approval invalidation, relation cardinality races and interrupted migration. Upgrade-from-previous-release test is mandatory from second release onward. Perform backup/PITR restore drill in staging.

## Deployment and rollback
Forward-only schema migrations; expand/backfill/contract; compatibility across old/new deployed binaries. Do not blindly DOWN a destructive migration. Validate backup before production migration; isolate migration credentials from app credentials. Roll back app where compatible or apply forward fix after integrity verification.

## Outstanding engineering review
No claim of SQL syntax/runtime validation has been made. Verify seed/bootstrap procedure, DB role GRANT/REVOKE policy, all relation concurrency races, retention/deletion and load characteristics as part of BC-002 and BC-005.
