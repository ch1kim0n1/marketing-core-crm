# Architecture decision baseline and open questions

Status: proposed; these are recommended defaults, not ratified decisions. Owners: technical lead and E1–E5.

## Proposed ADR baseline
Ratify or amend in week 1. Each ADR details an E-default in [DECISIONS.md](../DECISIONS.md) (mapping there) and may be implemented behind adapter seams before signoff, per its start-coding rule.

ADR-001 modular monolith, pnpm/Turborepo. Rationale: minimize deployment and transaction complexity. Revisit when independent scaling or release cadence is proven.
ADR-002 Fastify with TypeScript strict and Zod/OpenAPI. Alternative NestJS. Choose Fastify for small runtime and explicit composition; tradeoff less framework convention.
ADR-003 PostgreSQL relational core + JSONB for tenant-specific fields; graph stored as typed edges. Alternative dedicated graph DB only if measured graph queries require it.
ADR-004 Kysely + SQL migrations (proposed). Alternative Drizzle. Favor explicit SQL and typed queries; measure migration ergonomics.
ADR-005 OIDC authentication via standards-compliant provider; app-owned membership/role authorization. Do not conflate authentication with authorization.
ADR-006 Durable import jobs via PostgreSQL-backed queue initially; Temporal later if complex long-lived workflows require it. Never rely on in-memory job state.
ADR-007 S3-compatible object storage, per-tenant key namespace, checksum, retention and quarantine. Code talks only to the S3 API (`S3_ENDPOINT`). Hosting is Railway (D-001): use a Railway S3-compatible bucket if the plan offers one, else an external S3-compatible store in a US East region; pick before first staging deploy.
ADR-008 Provider-neutral model adapter with schema-constrained output and budgets; no dependency on one LLM for correctness. First provider: OpenAI (D-002), using JSON-schema-constrained structured output; responses are still validated by our own schema before use. Model ID from `MODEL_NAME`. With inference disabled, mapping falls back to deterministic heuristics plus manual review.
ADR-009 Deployment managed Postgres + containerized API/worker/web; avoid Kubernetes for MVP. Platform: Railway, US East (D-001), one service per container (web, api, import-worker) plus Railway Postgres. The app never uses Railway's default superuser at runtime: migrations create separate migration, runtime (no BYPASSRLS) and auth-resolver roles. Backups and restore must be proven in a staging drill before pilot data.
ADR-010 Eventing transactional outbox; at-least-once consumers and idempotency ledger.
ADR-011 Tenant isolation: composite FK + transaction-scoped RLS + application policy checks; dedicated DB for regulated customers later if needed.

## ADR format
Context; decision; alternatives; rationale; consequences; failure conditions; migration path; owner; approval date; revisit trigger. No irreversible technology commitment without a recorded ADR.

## Critical unresolved choices
- Data residency commitments, backup SLO and budget (platform/region decided: D-001).
- OIDC provider (deferred, D-003), enterprise SSO timing, invite and account recovery flows.
- Import size/row limits, file retention, object version retention.
- Initial marketing CRM feature parity definition and supported integrations.
- LLM privacy/retention terms, BYOK availability and redaction policy (provider decided: D-002).
- Pricing packaging, usage limits and free trial.
- Required compliance posture (SOC 2 readiness vs actual certification).
- Expected first customer scale and latency budget.

## Gate
No engineering ticket depending on a critical unresolved choice above (or an O-decision in DECISIONS.md) may begin implementation beyond an adapter/mock. Proposed ADR baselines do not block. ADR owner must approve and update dependent docs and tests.
