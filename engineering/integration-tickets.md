# Sprint-ready issue backlog: first vertical slice

Status: proposed tickets. IDs are stable documentation references; assign owners and create GitHub issues during kickoff. All tasks require unit, contract and integration evidence as applicable.

## Foundation
BC-001 E5: initialize pnpm/Turborepo workspace per repository-layout.md. Acceptance: clean checkout bootstraps and CI runs typecheck/lint/unit. Depends: ADR runtime/framework.
BC-002 E1: implement tenants, principals, memberships, RLS policies, tenant-scoped DB connection helper. Acceptance: F10 and RLS bypass tests pass. Depends: BC-001.
BC-003 E4: define OpenAPI 3.1 and generated TS client, standardized error envelope. Acceptance: contract tests for 401/403/404/409 and SDK compile. Depends: BC-001.
BC-004 E5: Docker Compose Postgres, object-store emulator, migration runner and fixture seed. Acceptance: one-command local startup and reset. Depends: BC-001.
BC-005 E1: versioned object types, objects, relations and optimistic concurrency. Acceptance: composite FK isolation, 409 conflict, audit events. Depends: BC-002/003.

## Import vertical slice
BC-010 E2: upload artifact contract, checksum, quarantine and streaming parser. Acceptance: F01/F05/F07/F11 parse or fail safely. Depends: BC-003/004.
BC-011 E2: source profiler and key/relation candidates. Acceptance: F02 candidate relation with evidence and confidence, no mutation. Depends: BC-010.
BC-012 E2: mapping IR validator/compiler and allowlisted transforms. Acceptance: F03/F04/F06/F12 deterministic output and rejected unsafe transforms. Depends: BC-011/005.
BC-013 E3: upload/profile/mapping wizard wired to generated SDK. Acceptance: keyboard navigation and all error states, fixture-driven Playwright. Depends: BC-003/011.
BC-014 E2+E5: staging import worker, checkpoints, retry/idempotency. Acceptance: F08/F09 exact reconciliation and no duplicates. Depends: BC-012/005.
BC-015 E3: validation, approval, progress and reconciliation screens. Acceptance: ambiguous mappings require approval; refresh restores state. Depends: BC-013/014.
BC-016 E1: source lineage and audit/outbox persistence. Acceptance: every imported record traces to artifact/table/row/mapping hash. Depends: BC-005/014.
BC-017 E3: generated contact/company workspace with search/filter/detail. Acceptance: F02 records visible, tenant scoped, stable pagination. Depends: BC-005/015.
BC-018 E5: full import-to-workspace E2E CI gate. Acceptance: G1 with F01–F13 and zero silent loss. Depends: BC-010 through BC-017.

## Marketing MVP
BC-020 E3: leads/deals/pipeline views and transitions; acceptance concurrent edit safe, accessible list alternative. Depends: BC-017.
BC-021 E1+E3: campaigns, segments and versioned filter AST; acceptance deterministic segment membership and auditable changes. Depends: BC-005/017.
BC-022 E4: read-only grounded assistant; acceptance every answer cites authorized source records, rejects cross-tenant prompts. Depends: BC-003/005.
BC-023 E5: performance, security, usability and recovery gate; acceptance G2 evidence recorded. Depends: BC-018/020/021/022.

## Integration glue
BC-030 E1/E2: agree published type/schema version and mapping IR interface; contract tests prevent drift. Before BC-012.
BC-031 E2/E3: agree import state and validation response payloads; mock API supports UI parallel work. Before BC-013.
BC-032 E1/E4: policy interface shared by UI, APIs and agent; no bypass paths. Before BC-022.
BC-033 E5/all: end-to-end tracing and correlation ID through upload, worker, DB, UI. Before G1.
BC-034 E5/all: release checklist, rollback and restore rehearsal. Before external pilot.

## Ticket template
Goal; requirement ID; owner; affected paths; API/schema/event contract; dependencies; implementation steps; threat/failure considerations; fixtures and test commands; observability; acceptance evidence; documentation changes; rollback. Do not start a ticket if critical contract is undecided.
