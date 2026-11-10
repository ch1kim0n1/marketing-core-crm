# Test plan and release gates

Status: proposed. Owners E5 + every component owner. Tests are executable obligations, not claims of passing.

## Fixture catalog
F01 clean single-table contacts; F02 contacts+companies with 1:n relation; F03 duplicate emails and conflicting names; F04 missing company foreign keys; F05 UTF-8/Latin-1 mixed encodings; F06 CSV injection formulas and hostile headers; F07 zip bomb and oversized XLSX; F08 interrupted import after batch 2; F09 identical reupload; F10 two tenants with colliding IDs; F11 nested JSON; F12 malformed date/currency; F13 malicious prompt instructions inside contact notes. Expected row counts, hashes and lineage stored with fixture manifests. F01–F13 are deliberately small correctness fixtures; exact counts live in each `*_expected.json` (see [fixture README](../tests/fixtures/imports/README.md)). Scale cases (e.g. 500 contacts + 60 companies, 10k/100k rows) use separate generated performance fixtures, not F01–F13.

## Tests by layer
Unit: schema validation, transform allowlist, type coercion, dedupe, policy evaluation, forecasting baselines.
Contract: OpenAPI schema compatibility, generated SDK compile, errors, pagination, idempotency.
Integration: transaction isolation, tenant composite FKs, RLS, optimistic concurrency, audit/outbox atomicity, worker checkpoint/replay.
E2E: upload → profile → review → approve → import → reconcile → contact search; marketing CRUD, segment, deal transition, agent read-only query.
Security: unauthenticated/unauthorized, IDOR, cross-tenant joins, malicious upload, prompt injection, stale approvals, SSRF, excessive permissions, rate limits.
Performance: 10k/100k synthetic rows, concurrent imports, API p95/p99, queue backlog, memory ceiling; thresholds must be measured and agreed before launch.
Recovery: worker crash, DB failover, storage timeout, duplicated event, PITR restore, canceled import.
Usability: five representative tasks completed without hints; capture success, time, error recovery and accessibility barriers.

## Phase gates
G0: clean checkout bootstrap, migrations and CI green; signed ADRs for stack, auth and tenancy.
G1: golden import counts reconcile exactly (parsed = imported + quarantined + explicitly skipped); no silent field loss; replay is idempotent; tenant isolation tests green.
G2: five CRM user journeys pass E2E; roles enforced; accessible keyboard path; metrics provenance visible.
G3: agent cannot mutate without policy; destructive actions require approval; prompt-injection and stale-plan tests pass; execution ledger verifies final state.
G4: forecasts beat naive baseline on time-held-out data; prediction interval calibration measured; low-data abstention works.
G5: paid pilot activation and unit economics validated before expansion claims.

## Defect severity
P0 cross-tenant leak, destructive unauthorized action, unbounded data loss: release blocker and incident response. P1 import corruption, broken critical workflow, audit omission: release blocker. P2 recoverable noncritical behavior: triage with owner and deadline. P3 cosmetic: backlog.

## Evidence required
Every gate has test command, CI link, fixture version, pass/fail count, reviewer and date. A document cannot mark a gate passed without recorded execution evidence.

## Recorded gate evidence
G1: [tests/g1/G1-REPORT.md](../tests/g1/G1-REPORT.md). G2 (automated criteria only): [tests/g2/G2-REPORT.md](../tests/g2/G2-REPORT.md), local run 2026-11-10, no CI link; usability tasks with real people and production recovery are not yet evidenced.
