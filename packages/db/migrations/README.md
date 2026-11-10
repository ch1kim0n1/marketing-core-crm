# Database migration contract

0001_initial.sql is a proposed first migration for PostgreSQL 16+, NOT executed or verified on a running database. It supplies the core tenant, role, domain, relation, import, audit, outbox and agent tables.

## Before use
- Pin migration runner; review/apply on empty database and prior-release snapshot in CI.
- Provision separate migration/runtime roles. Runtime must not own tables or have BYPASSRLS, SUPERUSER, or policy-change privileges.
- Set trusted tenant context only inside a DB transaction, for example: BEGIN; SET LOCAL app.tenant_id = 'verified-uuid'; ...; COMMIT; never from arbitrary user input.
- Implement constraints marked as follow-up at bottom of SQL (cardinality, idempotency ledger, mapping approval binding, field lineage).
- Data-model names in engineering/canonical-contracts.md are authoritative for requested application work.
- **This migration is not production-ready until the listed follow-up controls and DB tests are complete.**

## Acceptance
Migrate clean DB, create tenants A and B, verify all per-tenant tables deny missing/wrong context, check cross-tenant composite FK violations, test published schema immutability, simulate DB migration failure, verify backup restore and ensure down migrations are not used to reverse destructive changes.
