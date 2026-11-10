# Local development, onboarding and reproducible bootstrap

Status: **target implementation runbook**, not executable as of this doc's creation. E5 owns bootstrap; E1–E4 own their package scripts.

## Prerequisites to pin in first PR
Node.js active LTS pinned in .nvmrc / Volta; pnpm pinned via packageManager in root package.json; PostgreSQL 16+ service via Docker Compose; Docker Compose v2; Python 3.12+ only for later modeling. Pin package manager, lockfile, container digests and tool versions together to ensure reproducibility.

## Planned root commands (E5 must implement and verify)
```bash
corepack enable
pnpm install --frozen-lockfile
pnpm dev:infra           # start postgres, local object-store and local OIDC test issuer
pnpm db:migrate          # apply 0001–0003 with migration credentials
pnpm db:seed:synthetic   # create two synthetic tenants, roles, known test data
pnpm dev                 # Next.js web, Fastify API, import worker
pnpm lint && pnpm typecheck && pnpm test:unit
pnpm test:contracts && pnpm test:integration
pnpm test:e2e && pnpm test:security
```
These commands are the REQUIRED root script contract, not current working commands. Establish them in BC-001/004 before asking engineers to integrate features.

## Proposed local endpoints
Web: http://localhost:3000; API: http://localhost:3001; PostgreSQL inside Compose: 5432; object-store emulator: internal service endpoint; dev OIDC test issuer: internal configurable URL. Do not hardcode dev credentials in source; generate local mock users/secrets from bootstrap script and document test-only values.

## Environment variables
`DATABASE_URL` runtime least-privilege pool; `MIGRATION_DATABASE_URL` privileged migration role (not exposed to API or web); `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`; `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` for local emulator; `API_PUBLIC_URL`, `WEB_PUBLIC_URL`; `IMPORT_MAX_BYTES`, `IMPORT_MAX_ROWS`, `IMPORT_WORKER_CONCURRENCY`; `OTEL_EXPORTER_OTLP_ENDPOINT`; `MODEL_PROVIDER` (`openai` or `none`; default `none`), `MODEL_NAME`, `MODEL_API_KEY` (only when provider is `openai`), `MODEL_DAILY_BUDGET`. Create .env.example with placeholders only and separate values per environment.

Dev placeholder limits (engineering defaults, not advertised product limits, see O-007): `IMPORT_MAX_BYTES=52428800` (50 MiB), `IMPORT_MAX_ROWS=100000`, `IMPORT_MAX_DECOMPRESSED_BYTES=262144000` (250 MiB), `IMPORT_WORKER_CONCURRENCY=2`. Tests must not need a model key: CI runs with `MODEL_PROVIDER=none` and a recorded-response stub. Secrets live in GitHub Actions secrets and Railway variables, never in the repo.

## Tenant-safe DB helper implementation
A request authenticates bearer, authorizes selected workspace and opens a SQL transaction. Inside it issue `SET LOCAL app.tenant_id = <verified UUID>` using parameter-safe DB APIs. Every repository gets transaction handle, never a global unscoped connection. Always confirm session reset by returning pooled connection and testing cross-tenant transactions back-to-back.

## Local demo workflow
Seed two tenants; user A logs into A, uploads F02 files, views inferred company/contact mappings, approves/reconciles, opens contacts, searches alice@acme.example, links Acme Growth and creates lead. User B may not access A's import, contact, artifact or agent plan. Kill import worker during batch and restart; final counts unchanged.

## First-PR acceptance
Clean checkout on Linux/macOS/Windows with Docker/WSL documented; one README install; smoke GET health; UI boots; sample migration runs; seeded tenant IDs not secrets; contract linter runs; no production credentials or data; CI outputs reproducible evidence. Any command above not actually implemented must be marked TODO in onboarding until done.