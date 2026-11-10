# Repository layout and dependency rules

**Status:** Proposed implementation contract. **Owner:** platform lead.

## Monorepo structure

```text
apps/
  web/                   # Next.js CRM, import wizard, admin console
  api/                   # Fastify HTTP boundary, OpenAPI, auth middleware
packages/
  contracts/             # Zod schemas, domain DTOs, generated OpenAPI types
  domain/                # Entities, relation constraints, capability rules
  db/                    # SQL migrations, repositories, tenant scoping
  authz/                 # Policy decisions, grants, permission tests
  migration-core/        # Profiling, mapping IR, compiler, validation
  semantic/              # Ontology metadata, lineage, schema registry
  agent-runtime/         # Intent validation, plans, approvals, executor
  ui/                    # Shared components and design tokens
workers/
  import-worker/         # Durable ingest and import jobs
  intelligence-worker/   # Python analytics and forecasting, later phase
infra/
  local/                 # Docker Compose, seed, development dependencies
  deploy/                # IaC and environment definitions
tests/
  fixtures/              # Synthetic imports and golden results
  e2e/                   # Browser-to-database journeys
  security/              # Tenant and adversarial test suites
executive/ business/ engineering/
```

## Dependency direction

Apps and workers depend on packages; packages never depend on apps. Domain and contracts do not import HTTP, React or storage implementations. Database adapters implement domain interfaces. Migration and agent code call authorized domain capabilities, never bypass repositories. Cycles in package dependency graph fail CI.

## Baseline choices

Node.js active LTS, pnpm workspaces, Turborepo, TypeScript strict, Fastify, Next.js, PostgreSQL, Kysely (proposed ADR-004; Drizzle was the considered alternative), Zod, Vitest, Playwright, OpenTelemetry, Docker Compose. Use Python only for numerical modeling; do not introduce Rust or a graph DB before profiling demonstrates need.

## Local setup acceptance

One documented command installs dependencies, one starts services, one seeds synthetic tenants, one runs lint/typecheck/unit/integration/e2e. CI must run on every PR; secrets are injected via environment or secret manager. No production data in fixtures.

## Integration rule

Any changed API, event, table or capability requires: versioned contract, consumer test, backward compatibility note, migration/rollback plan and telemetry. PRs link requirement ID, test evidence and owning document.
