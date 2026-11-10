# Implementation roadmap and release gates

**Status: implementation plan, not evidence of shipped functionality.**

## Phase 0 — Foundation
Deliver repo tooling, ADRs, local Docker environment, CI, OpenAPI skeleton, tenant model, authorization middleware, observability baseline, fixture datasets, threat model and UX wireframes. **Gate:** clean bootstrap, CI green, tenant isolation tests pass, documented contracts.

## Phase 1 — Vertical slice
Upload supported CSV bundle → profile source → infer entities/relationships → review mappings → compile versioned transformations → validate and import → generate CRM workspace → inspect audit and reconcile counts. **Gate:** no silent data loss, referential integrity verified, reproducible import, retry/idempotency tested, first user completes journey.

## Phase 2 — Competitive marketing MVP
Contacts, companies, leads, pipelines, campaigns, segments, reporting, roles, basic workflow automation and guided error recovery. Read-only assistant first. **Gate:** five benchmark tasks completed by nontechnical testers, permissions and critical security tests pass, documented feature parity with chosen pilot requirements.

## Phase 3 — Standalone infrastructure
External migration APIs, typed agent capabilities, permission-gated writes, dry runs, approval checkpoints, trace viewer, compensating recovery, semantic ontology exploration. **Gate:** adversarial tool/agent evaluations and API contract tests pass.

## Phase 4 — Predictive intelligence
Historical analytics, backtested forecasting, calibrated intervals, scenario exploration, insufficient-data abstention and model monitoring. **Gate:** beats defined naive baselines on held-out periods and displays uncertainty honestly.

## Phase 5 — Expansion
Additional vertical templates, standalone intelligence APIs, authorized aggregate benchmarks, partner ecosystem and operational maturity. **Gate:** verified customer demand, rights to use data and sustainable unit economics.

## Work-ticket contract
Each issue must specify: business requirement ID, user story, scope exclusions, dependencies, schema/API changes, algorithm, threat considerations, observability, test fixtures, measurable acceptance criteria, rollback and documentation links. No ambiguous 'implement AI' tasks.

## Suggested first sprint
E1: tenant-scoped entity/relation schema and policy tests. E2: CSV profiler + deterministic mapping IR. E3: import wizard and mapping-review wireframe. E4: OpenAPI typed capability catalog + dry-run contract. E5: Docker bootstrap, CI, fixtures, traces and integration harness. Merge through contract-first reviews.
