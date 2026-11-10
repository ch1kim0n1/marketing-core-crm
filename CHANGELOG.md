# Changelog

One entry per milestone of the Phase 0 to 2 build. Each entry says what was built, how it was checked, the QA verdict, the Railway deploy check and what is still open. Verdicts only count with the commands and results listed under them.

Plan: M1 scaffold, M2 foundations, M3 import slice, M4 G1 gate, M5 CRM pipeline and campaigns, M6 assistant, export and dashboard, M7 G2 evidence. Decisions referenced here live in [DECISIONS.md](DECISIONS.md).

## Before the build (2026-11-09)

- Docs reconciled: one start-coding rule, stack choices aligned (Fastify, Kysely), migration 0003 referenced everywhere, ID glossary, REQ tags.
- Decisions recorded: Railway in US East (D-001), OpenAI `gpt-6-luna` with a $3 daily cap (D-002), login provider deferred (D-003), Railway CLI and private milestone deploys allowed (D-004, D-005), demo data after M5 (D-006).
- Fixtures F05 to F13 written with expected results, plus seed object types and import error codes.
- UI kit: Twenty CRM's `twenty-ui` package (MIT) will be vendored into packages/twenty-ui. The rest of Twenty is AGPL and is used as a layout reference only.
- SQL migrations 0001 to 0003 applied cleanly on a throwaway Postgres 16 (27 tables).

## M1: Scaffold (2026-11-09) PASS WITH NOTES

Lane: infra (Devin), finished by the orchestrator. Tickets BC-001, BC-004.

What was built
- pnpm 9 + Turborepo monorepo with 11 workspace packages (apps/web, apps/api, workers/import-worker and 8 packages), TypeScript strict with erasable syntax only so Node runs the sources directly.
- Docker Compose project `bc-dev`: Postgres 16, MinIO (S3-compatible) with bucket `bc-dev-artifacts`, mock OIDC issuer.
- Migration runner with a sha256 drift check, `db:reset`, and an idempotent two-tenant seed that loads the fixture object types.
- CI workflow (lint, typecheck, unit tests, migrate twice, seed twice) and ONBOARDING.md.
- Prepared for M2: twenty-ui vendored at packages/twenty-ui (MIT, source commit in VENDORED.md), domain ports and generated OpenAPI types in @bc/contracts.

How it was checked
- `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: all pass, 11 of 11 tasks each.
- `pnpm dev:infra`: Postgres, MinIO and OIDC healthy; bucket created; OIDC discovery document served.
- `pnpm db:migrate` twice: 3 applied, then 0 applied. `pnpm db:seed:synthetic` twice: same two tenants, no new rows (2 tenants, 2 principals, 2 memberships, 6 object types, 2 relation types). `pnpm db:reset` recreates and migrates.

Notes
- The Devin lane stalled three times on empty model replies and was stopped by the watchdog. The orchestrator finished the last steps: fixed the MinIO healthcheck (the image has no curl), wrote ONBOARDING.md, removed em dashes, made CI assert the second migrate is a no-op.
- Local corepack is too old to fetch pnpm 9, so pnpm runs through `npx -y pnpm@9.15.0`. CI uses Node 24 corepack.
- CI has not run on GitHub yet because nothing is pushed.
- Railway check skipped for M1: there is no service to deploy yet. First deploy check runs at M2 with the real API.

## M2: Foundations (2026-11-09) PASS WITH NOTES

Lanes: db, api, mig, web, qa (Devin), with orchestrator fixes. Tickets BC-002, BC-003, BC-005, BC-010, BC-011, BC-013. Commits d411c84 (backend) and 92a7505 (web).

What was built
- Database: three roles (bc_migrator owns the schema, bc_runtime has no RLS bypass, bc_resolver reads only the workspace directory). Tenant unit of work that sets the tenant, re-checks membership and loads grants in every transaction. Repositories for object types, objects, relations, audit and idempotency, each write with audit and outbox rows in the same transaction. Filters are parameterized; field names must match a fixed pattern.
- API: Fastify v1 routes for object types, objects, relations and audit. OIDC bearer tokens, X-Workspace-ID tenancy, capability checks, standard envelopes, Idempotency-Key on writes.
- Import parsing: CSV, JSON, XLSX and ZIP readers with size, row, nesting and decompression limits, and rejection of absolute paths, `..` and symlinks in archives. Column profiling with type guesses, key and relation candidates.
- Web: upload, inspect and map steps of the import wizard, built on the vendored twenty-ui kit, running against a mock API.
- Tests: integration and security harness with a fresh database per run, RLS coverage on every tenant table, role privilege tests.

How it was checked (local, 2026-11-09)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 11 of 11 tasks each.
- `pnpm test:contracts` (API 69 tests), `pnpm test:integration` (db 29, root 18), `pnpm test:security` (16), `pnpm fixtures:verify`: all pass.
- Web: lint, typecheck, unit tests, `next build`, Playwright 4 passed with axe checks.

Railway deploy check (private, no public domain)
- `api` service built from the repo Dockerfile, health check passed, server listening.
- On Railway Postgres 18: all 4 migrations applied, roles created; bc_runtime connects with RLS bypass off and sees 0 rows without a tenant set.
- One live model call (`gpt-6-luna`, 18 tokens): key works.

Notes
- Review found that tokens without `exp` and any signing algorithm were accepted. Fixed: `exp` is required and only RS256, PS256, ES256 and EdDSA are allowed. Regression tests added.
- The Railway pre-deploy hook did not run, so migrations were applied by hand over `railway ssh`. The start command now runs migrations and role setup before the API starts.
- The web lane stalled on its last lint step; the orchestrator finished it and removed Next build output that the lane had left in the tree.
- The API still runs on an in-memory store in M2. M3 wires it to Postgres.
- Railway `railway.json` support ends 2026-12-01; move to the new config format before then.
- CI has not run on GitHub because nothing is pushed.
