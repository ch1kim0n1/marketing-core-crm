# Reference architecture

**Status: proposed design.** Baseline choices are proposed ADRs ([list](architecture-decisions-and-open-questions.md)) and may be implemented behind adapter seams before ratification; see the start-coding rule in [DECISIONS.md](../DECISIONS.md).

## Core shape
One monorepo; modular monolith for deterministic business services; independently runnable migration/ML workers when warranted. Avoid premature microservices, graph databases and Kubernetes.

```mermaid
flowchart TD
  UI[CRM UI / SDK / Agent Client] --> API[Authenticated Typed API]
  API --> AUTH[Policy and Capability Gate]
  AUTH --> DATA[Data Core and Semantic Catalog]
  AUTH --> EXEC[Intent Planner / Deterministic Executor]
  MIG[Migration Profiler / Schema Compiler] --> DATA
  DATA --> ONT[Ontology and Intelligence]
  EXEC --> DATA
  DATA --> PG[(PostgreSQL)]
  MIG --> OBJ[(Object Storage)]
  EXEC --> AUDIT[Audit / Trace / Recovery]
```

## Stack baseline
TypeScript, Fastify (ADR-002; NestJS was the considered alternative), Next.js/React, pnpm/Turborepo, Tailwind/shadcn, PostgreSQL, pgvector if justified, object storage, Redis/queue when needed, Python/FastAPI for modeling, Rust only for profiled hotspots, OpenAPI and generated SDKs, OpenTelemetry, Docker, GitHub Actions. Database access via Kysely + explicit SQL migrations (ADR-004).

## Tenant and data invariants
Every business entity has tenant ID, stable object ID, schema version, creation/update timestamps and provenance where imported. All read/write paths enforce tenant and capability policies. Preserve raw import artifacts immutably for retention period. Mapping specs are versioned and reproducible. Write operations are idempotent or explicitly nonretryable.

## Capability boundary
Agent outputs structured intents, not raw SQL. Planner returns typed operations, preconditions, required permissions, dry-run effects and approval requirements. Execution is deterministic, auditable and rejects unknown actions. UI and agents share the same authorized business capabilities.

## Ontology
Represent object types, relation types, action capabilities, lineage and constraints in versioned metadata. Start with relational tables and indexed edges; only adopt graph infrastructure after real query profiling. Forecasting consumes versioned feature sets, backtests and uncertainty estimates; language models explain outputs but never invent numeric predictions.
