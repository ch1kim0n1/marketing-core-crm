# Five-engineer implementation handoff

Status: proposed allocation. Team lead must assign actual owners. Read architecture.md, repository-layout.md, data-platform-spec.md, migration-engine-spec.md, crm-product-spec.md, agent-runtime-spec.md and quality-and-security.md before coding.

## Contract-first first week
Day 1: agree TypeScript runtime, Fastify, database library, API error shape, Zod schema strategy, tenant model, migration mapping IR, CI gates. Record ADRs. Day 2: create monorepo, contract packages, synthetic fixture bundle and local PostgreSQL. Day 3–4: implement vertical interfaces with mock adapters and contract tests. Day 5: demonstrate upload → mapping preview → mock import → contact list using fixtures, with no pretend production readiness.

## Parallel workstreams
E1 Platform: tenant/principal/roles; object and relation schema; RLS and authorization; versioned type registry; audited CRUD. Deliver tables, repositories, API contracts, tests. Dependency: ADR and contract freeze.
E2 Migration: streaming parser; profiler; mapping IR; deterministic compiler; staging importer; reconciliation and quarantine. Deliver import state machine, fixtures, API contracts, tests. Dependency: object type and source artifact contracts.
E3 CRM/UX: design tokens, onboarding wizard, mapping review, contact/company lists, lead/deal pipeline and accessible states. Deliver tested UI wired to generated SDK. Dependency: API mock schemas; no wait for live backend.
E4 Agent/API: Fastify service, OpenAPI generation, capability registry, read-only grounded query, plan validation and approval prototype. Deliver typed contracts and policy tests. Dependency: authz and domain interfaces.
E5 Infra/quality: Docker Compose, CI, test database isolation, fixtures, tracing, import worker queue, staging deployment and performance harness. Deliver reproducible bootstrap and release gate dashboard. Dependency: repo toolchain decisions.

## Integration milestones
I1 Contract freeze: schemas and typed SDK compile across all packages; no circular dependencies.
I2 Import dry-run: unfamiliar fixture parsed and mapped, errors visible, no writes before approval.
I3 Persistence: approved import creates tenant-scoped objects with source lineage and reconciliation.
I4 CRM usable: five canonical workflows pass in browser, including error states and accessibility.
I5 Hardening: tenant isolation, crash/retry, security fuzz, load and recovery gates pass.

## Definition of ready for any issue
Requirement ID, owner, exact package paths, upstream/downstream interface, fixtures, acceptance tests, failure semantics, telemetry and rollback approach. A task without these is not ready for assignment.

## Definition of done
Reviewed code, green typecheck/lint/unit/integration, migration tests where relevant, no critical security findings, observability, documentation updated, demo evidence, compatibility review, acceptance criteria signed off. Merge small PRs behind feature flags; integrate daily.

## Decisions to record in week 1
Ratify or amend the baseline ADRs: Fastify (ADR-002), Kysely (ADR-004), PostgreSQL-backed jobs (ADR-006), object storage interface (ADR-007), tenant RLS (ADR-011). These do not block coding; implement behind adapter seams meanwhile (see start-coding rule in DECISIONS.md).
Blocking beyond adapter/mock: authentication provider (O-005), cloud storage provider and region (O-004), import limits and retention (O-007, O-003), model gateway provider (O-006). Record an ADR for each, including owner and date. Do not invent settled decisions.
