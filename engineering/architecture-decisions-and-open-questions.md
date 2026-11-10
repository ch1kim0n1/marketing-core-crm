# Architecture decision baseline and open questions

Status: proposed; these are recommended defaults, not ratified decisions. Owners: technical lead and E1–E5.

## Decisions to ratify before coding
ADR-001 modular monolith, pnpm/Turborepo. Rationale: minimize deployment and transaction complexity. Revisit when independent scaling or release cadence is proven.
ADR-002 Fastify with TypeScript strict and Zod/OpenAPI. Alternative NestJS. Choose Fastify for small runtime and explicit composition; tradeoff less framework convention.
ADR-003 PostgreSQL relational core + JSONB for tenant-specific fields; graph stored as typed edges. Alternative dedicated graph DB only if measured graph queries require it.
ADR-004 Kysely + SQL migrations (proposed). Alternative Drizzle. Favor explicit SQL and typed queries; measure migration ergonomics.
ADR-005 OIDC authentication via standards-compliant provider; app-owned membership/role authorization. Do not conflate authentication with authorization.
ADR-006 Durable import jobs via PostgreSQL-backed queue initially; Temporal later if complex long-lived workflows require it. Never rely on in-memory job state.
ADR-007 S3-compatible object storage, per-tenant key namespace, checksum, retention and quarantine; exact provider selected at deployment.
ADR-008 Provider-neutral model adapter with schema-constrained output and budgets; no dependency on one LLM for correctness.
ADR-009 Deployment managed Postgres + containerized API/worker/web; avoid Kubernetes for MVP.
ADR-010 Eventing transactional outbox; at-least-once consumers and idempotency ledger.
ADR-011 Tenant isolation: composite FK + transaction-scoped RLS + application policy checks; dedicated DB for regulated customers later if needed.

## ADR format
Context; decision; alternatives; rationale; consequences; failure conditions; migration path; owner; approval date; revisit trigger. No irreversible technology commitment without a recorded ADR.

## Critical unresolved choices
- Target cloud/region and data residency commitments.
- OIDC provider, enterprise SSO timing, invite and account recovery flows.
- Import size/row limits, file retention, object version retention.
- Initial marketing CRM feature parity definition and supported integrations.
- LLM privacy terms, default provider, BYOK availability and redaction policy.
- Pricing packaging, usage limits and free trial.
- Required compliance posture (SOC 2 readiness vs actual certification).
- Expected first customer scale and latency budget.

## Gate
No engineering ticket depending on an unresolved choice may begin implementation beyond an adapter/mock. ADR owner must approve and update dependent docs and tests.
