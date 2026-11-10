# Infrastructure, deployment and incident runbook

Status: proposed. Owner E5. Do not deploy until threat model and secret management decisions are signed off.

## Environments
local: Docker Compose Postgres, API, web, import worker, object-store emulator, optional Redis; synthetic data only.
ci: ephemeral DB per test run, migrations from empty and prior-release snapshots, no long-lived secrets.
staging: Railway, US East (D-001): Railway PostgreSQL, separate web/api/import-worker services, S3-compatible bucket (ADR-007), Railway variables as secret store, OIDC (supplier pending D-003), telemetry, seeded synthetic tenant. Nothing deploys to staging until D-003 is resolved.
production: platform per D-001 only after the staging restore drill proves backups/PITR; managed PostgreSQL with PITR, private network, TLS, object storage encryption, scoped service identities, rate limiting, backups and alerting.

## Delivery pipeline
PR: formatting → lint/typecheck → unit → contract → DB migration/integration → security static checks → browser smoke → artifact build. Merge: deploy staging → migrate → synthetic import E2E → manual gate for production. Production: apply expand migrations under lock → deploy API/worker/web with version compatibility → smoke → watch error rate and queue → rollback binaries or forward-fix schema. Never automatically reverse destructive DB migrations.

## Required configuration
Full variable list in [local bootstrap](local-development-bootstrap.md#environment-variables). Deployment adds: STORAGE_KMS_KEY (if the bucket supports it). Core: DATABASE_URL, MIGRATION_DATABASE_URL, OIDC_ISSUER, OIDC_AUDIENCE, S3_ENDPOINT, S3_BUCKET, MODEL_PROVIDER, MODEL_NAME, MODEL_API_KEY, OTEL_EXPORTER_OTLP_ENDPOINT, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, IMPORT_WORKER_CONCURRENCY, API_RATE_LIMIT. Inject secrets via secret manager; no committed .env with real credentials. Distinguish public frontend config from secrets.

## SLO proposals (validate by pilot)
API monthly availability 99.9%; read p95 <500ms for representative indexed queries; write p95 <800ms excluding imports; import completion time measured by file size and queue depth, not a universal promise. Alerts: error budget burn, queue oldest age, import failures, DB saturation, RLS policy failures, elevated authorization denials, storage failures, failed backup, agent execution mismatches.

## Operational procedures
Import stuck: inspect job ID, stage, checkpoint, worker logs and outbox; never re-run blindly; reconcile idempotency ledger. Tenant data exposure suspected: suspend affected access, preserve logs, rotate credentials, incident command, scope affected records, notify under applicable policy. DB corruption: stop writes, select verified PITR timestamp, restore to isolated environment, reconcile tenant counts, authorize cutover. Agent action mismatch: disable write capabilities via feature flag, preserve execution trace, assess compensations.

## Disaster recovery acceptance
Quarterly restore rehearsal in isolated environment; record RPO/RTO measured values, integrity checks, schema compatibility and owner signoff. No published RPO/RTO commitment before demonstrated restore.

## Cost tracking
Tag spend by environment and tenant where practical. Track storage bytes, DB compute, imports per GB, worker time, model tokens, API requests, observability ingestion, support cost. Set budgets and kill switches for runaway agent/model jobs.

## Restore rehearsal procedure (local drill, BC-034)
`pnpm restore:rehearse` (script: `scripts/restore-rehearsal.mjs`). It dumps the local dev database with `pg_dump -Fc`, restores into an isolated database, compares per-tenant row counts for every tenant table, checks that RLS still isolates tenants in the restored copy, records dump and restore seconds, then drops the copy. Latest result: [tests/g2/G2-REPORT.md](../tests/g2/G2-REPORT.md). A passing drill proves the procedure and integrity checks only. The production drill (Railway backup or PITR into an isolated service, owner signoff, measured RPO/RTO) is still required before any commitment.

## Rollback
API, worker and web are stateless: redeploy the previous Railway deployment (`railway redeploy` on the prior build) and confirm `/health`. Migrations are expand-only; do not reverse them. If a migration is wrong, ship a forward fix. Disable the assistant at once by setting `MODEL_PROVIDER=none` (no redeploy of code needed). Exports are read-only and safe to disable by removing the route's S3 credentials.

## Web service and sign-in (M8)
- Services on Railway staging: api, worker, web, oidc (mock), Postgres. The web service builds from `Dockerfile.web` (service variable `RAILWAY_DOCKERFILE_PATH=Dockerfile.web`). It has no public domain: the issuer is a mock that signs in anyone (D-005), so nothing is exposed until a real provider is chosen (D-003).
- Railway runs every service on port 8080. The web service proxies `/v1/*` to the API at `API_INTERNAL_URL` (for example `http://api.railway.internal:8080`). Next.js bakes this address into the build, so it is also a Docker build argument: change the variable and redeploy the web service.
- Web build variables (none secret): `NEXT_PUBLIC_AUTH_MODE=oidc`, `NEXT_PUBLIC_OIDC_ISSUER`, `NEXT_PUBLIC_OIDC_CLIENT_ID`. The issuer URL must be the one the browser can reach.
- API `OIDC_AUDIENCE` takes a comma separated list. The mock issuer puts its issuer id in `aud` for browser sign-in, so dev and staging list the client id and `default`. A real provider gets exactly one value.
- Browser uploads send the file straight to the storage bucket with a short-lived link, so the bucket needs a CORS rule that allows PUT from the web origin. Not configured yet.
- Smoke from inside Railway: `railway ssh --service api -- "node scripts/staging-smoke-web.mjs"` (web health, login page, proxy, create workspace, isolation) and `node scripts/staging-smoke.mjs` (import, CRM, assistant, export).
- Rollback: redeploy the previous deployment of the web service; the API and database are unaffected. Migration 0006 only adds a nullable column.
