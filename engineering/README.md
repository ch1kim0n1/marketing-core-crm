# Engineering — implementation handoff index

**Status:** detailed design and proposed implementation contracts. This is not yet a tested deployed system. Read in order, do not substitute founder intuition for specified inputs/outputs.

## Read first: shared truth and startup
1. [Team handoff](../TEAM-START-HERE.md), [decision register](../DECISIONS.md), [approved vs open choices](architecture-decisions-and-open-questions.md).
2. [Product requirements and MVP/non-goals](product-requirements-v1.md) and [canonical vocabulary/contracts](canonical-contracts.md).
3. [Local bootstrap plan](local-development-bootstrap.md), [identity/authorization/tenant flows](authentication-authorization-tenancy.md), [workspace bootstrap and discovery](workspace-bootstrap-and-identity-resolution.md) and [product modularity/entitlements](product-modularity-and-entitlements.md).
4. [Architecture](architecture.md), [repository layout](repository-layout.md), [implementation roadmap](implementation-roadmap.md).
5. [Five-engineer ownership](five-engineer-handoff.md), [weekly build/PR rhythm](weekly-build-and-pr-review.md), [implementation tickets](integration-tickets.md), [requirements traceability](requirements-traceability.md).

## Core subsystems
- [Data platform](data-platform-spec.md) and [database DDL/migration invariants](database-ddl-and-migrations.md).
- [Adaptive migration](migration-engine-spec.md), [semantic schema compiler](semantic-schema-compiler-spec.md) and [exact import execution/recovery](import-determinism-and-recovery.md).
- [Marketing CRM](crm-product-spec.md) and [frontend/UX workflows](frontend-ux-implementation.md).
- [Ontology/analytics/forecasting](ontology-intelligence-spec.md).
- [Governed agent runtime](agent-runtime-spec.md) and [policy, observability and recovery](agent-policy-observability-spec.md).
- [Versioned API contracts](api-contracts-v1.md) and [example payloads](api-example-payloads.md).
- [Vendor integration and data portability](integrations-and-portability.md).

## Trust, delivery and validation
- [Security threat model](security-threat-model.md) and [quality baseline](quality-and-security.md).
- [Testing matrix and release gates](test-plan-and-release-gates.md).
- [Deployment and incident runbook](deployment-runbook.md); [observability and cost accounting](observability-quality-and-unit-economics.md).
- [Handoff readiness checklist](decision-ready-release-checklist.md) and [audit of authored vs verified deliverables](handoff-audit.md).

## Machine-readable contract source files
- [OpenAPI 3.1 starter](../packages/contracts/openapi.json), [mapping IR JSON Schema](../packages/contracts/schemas/mapping-ir.v1.schema.json), and [agent plan schema](../packages/contracts/schemas/agent-plan.v1.schema.json).
- [Initial SQL migration](../packages/db/migrations/0001_initial.sql) and [integrity/approval migration](../packages/db/migrations/0002_integrity_and_approvals.sql), and [private workspace directory migration](../packages/db/migrations/0003_workspace_directory.sql).
- [Synthetic fixture inputs and expected results](../tests/fixtures/imports/README.md) (initial F01–F04 only).
- [Contract implementation guide](contract-implementation-guide.md).

**These source files are proposed and have not been validated by production CI.** Do not mark release gates complete based on their presence.

## How to start work
Agree and record the minimal blocking ADRs; pin schema/API naming to canonical-contracts.md; run or implement reproducible local bootstrap; assign E1–E5; create BC-series issues from integration-tickets.md; use a generated TS SDK and synthetic fixtures; integrate daily. A feature must have a test with observable expected outcome, not only screenshots.

## Source hierarchy
Ratified OpenAPI/SQL/JSON Schema + ADRs > canonical-contracts.md > per-subsystem specifications > historical examples in older docs. If two sources conflict, **stop that implementation path**, reconcile through PR and add a regression test. Product scope changes require product/leadership approval. Do not fake a decision as approved.
