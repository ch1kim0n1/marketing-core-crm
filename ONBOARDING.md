# Onboarding

How to get Business Core running on your machine. Every command marked "working" was run on macOS on 2026-11-09. Anything marked TODO does not exist yet.

## Prerequisites

- Node.js 24 or newer (`.nvmrc` pins 24).
- pnpm 9.15.0. `corepack enable` picks it up from `package.json`. If your corepack is old and fails with a signature error, run pnpm through npx instead: `npx -y pnpm@9.15.0 <command>`.
- Docker with Compose v2, running.

## First run

| Step | Command | Status |
|---|---|---|
| Install dependencies | `pnpm install --frozen-lockfile` | working |
| Start Postgres 16, MinIO and the mock OIDC issuer | `pnpm dev:infra` | working |
| Apply SQL migrations 0001 to 0003 | `pnpm db:migrate` | working |
| Create two synthetic tenants with seed object types | `pnpm db:seed:synthetic` | working |
| Lint, typecheck, unit tests | `pnpm lint && pnpm typecheck && pnpm test:unit` | working |
| Start web, API and import worker | `pnpm dev` | working (placeholders until M2) |
| Verify fixture hashes | `pnpm fixtures:verify` | working |
| Integration tests (own qa_* databases) | `pnpm test:integration` | working, needs `pnpm dev:infra` |
| Security tests (roles, RLS, tenant isolation) | `pnpm test:security` | working, needs `pnpm dev:infra` |
| Contract suite | `pnpm test:contracts` | skeleton: exits 0, no package suites yet |
| Browser e2e | `pnpm test:e2e` | TODO (needs the web app and `pnpm exec playwright install chromium`) |

`pnpm db:migrate` is safe to run again: it skips files already applied and stops if an applied file changed. `pnpm db:seed:synthetic` is also safe to rerun and prints the two tenant IDs. They are not secrets.

Integration and security tests clone a migrated `qa_template` database into per-file `qa_it_*` databases on the dev Postgres server, connect as `bc_runtime`, and drop the clones afterwards. They never touch `business_core`. Role passwords default to the dev values in `.env.example`; override with `BC_MIGRATOR_PASSWORD`, `BC_RUNTIME_PASSWORD`, `BC_RESOLVER_PASSWORD` or point `QA_ADMIN_DATABASE_URL` at another server. See tests/README.md for harness details and the X-Request-ID convention M3 must test.

## Local services

| Service | Address |
|---|---|
| Postgres | `localhost:54329`, database `business_core` |
| MinIO API / console | `http://localhost:59000` / `http://localhost:59001`, bucket `bc-dev-artifacts` |
| Mock OIDC issuer | `http://localhost:58080/default` |
| Web / API | `http://localhost:3000` / `http://localhost:3001` |

All credentials in `.env.example` are for these local containers only. Copy it to `.env` if you want to change anything.

## Reset

- `pnpm db:reset` drops the dev database and applies the migrations again.
- `pnpm dev:infra:down` stops the containers. `pnpm dev:infra:reset` also deletes their data.
- Test databases named `qa_*` are dropped by the suites; `qa_template` remains and is rebuilt by migrations on the next run.
