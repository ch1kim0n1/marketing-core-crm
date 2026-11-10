# Tests

Executable obligations for Business Core. See engineering/test-plan-and-release-gates.md for the fixture catalog (F01-F13) and release gates. A test file existing is not proof it passes; CI output is the evidence.

## Layout

- `fixtures/` synthetic inputs and expected results. `fixtures/manifest.json` pins every file by sha256 and byte size; `pnpm fixtures:verify` fails when a fixture changes without a manifest update. Regenerate with `pnpm fixtures:manifest` only for intentional fixture changes.
- `integration/` Postgres integration tests and the shared harness in `integration/harness/`.
- `security/` database role and tenant isolation tests, also on the harness.
- `e2e/` Playwright browser tests (chromium only) against the web app.

## Commands

- `pnpm fixtures:verify` check fixture hashes against the manifest.
- `pnpm fixtures:manifest` rewrite the manifest after an intentional fixture change.
- `pnpm test:integration` turbo `test:integration` tasks plus `tests/integration`.
- `pnpm test:security` turbo `test:security` tasks plus `tests/security`.
- `pnpm test:e2e` turbo `test:e2e` tasks plus Playwright in `tests/e2e`.
- `pnpm test:g1` the G1 gate run: every `tests/integration/imports` fixture test plus the import worker integration suite, with `G1_RECORD=1` and `G1_STRESS=1`. Completed imports append one JSON line each to `.tmp/g1/records.jsonl`, the 100k stress fixture generates its CSV under `.tmp/qa`, and `scripts/g1-report.mjs` writes `tests/g1/G1-REPORT.md` and `tests/g1/g1-report.json`. Exit code is non-zero when the report verdict is FAIL.

Integration and security tests need the dev Postgres from `pnpm dev:infra` (or `MIGRATION_DATABASE_URL`/`QA_ADMIN_DATABASE_URL` pointing at a migrated server). They create and drop their own `qa_template` and `qa_it_*` databases and never touch `business_core` or other lanes' prefixes.

## Integration harness

`tests/integration/harness/index.ts` exports:

- `withTestDb()` returns the per-test-file `TestDb`. First call clones `qa_template` (built once per run from `packages/db/migrations`) into `qa_it_<random>`; the clone drops automatically when the file finishes. `createTestDb()` makes additional independent clones.
- `TestDb.runtime` is a `pg` Client connected as `bc_runtime` with no tenant context. `TestDb.admin` is connected as the migration role for setup and assertions that must bypass RLS. `db.asTenant(tenantId, fn)` runs `fn` in a transaction on the runtime connection with `app.tenant_id` set (`SET LOCAL` semantics, rollback on throw).
- `seedTenant(slug)` creates a tenant with an owner role, one principal, one membership, and the published object/relation types from `fixtures/object-types.v1.json`. Returns ids. Idempotent per slug inside the clone.
- `loadFixture(id)` returns `{ id, fixture, files, expected }` for `f01`-`f13` (case-insensitive). `files` holds `{ name, bytes, sha256 }` for every non-expected file, sorted by name; `expected` is the parsed `f<NN>_expected.json` or null (F07). F09/F10 carry only expected JSON because they reuse F01/F02 inputs.

Roles `bc_migrator`, `bc_runtime`, `bc_resolver` are created by the harness when missing, per contract db-roles, until `pnpm db:roles:dev` owns them. Passwords come from `BC_MIGRATOR_PASSWORD`, `BC_RUNTIME_PASSWORD`, `BC_RESOLVER_PASSWORD` (dev values in `.env.example`).

Example:

```ts
import { beforeAll, describe, expect, it } from 'vitest';
import { seedTenant, withTestDb, type TestDb } from './harness/index.ts';

let db: TestDb;
beforeAll(async () => {
  db = await withTestDb();
});

it('scopes reads to the tenant', async () => {
  const tenant = await seedTenant('my-tenant');
  const rows = await db.asTenant(tenant.tenantId, (client) =>
    client.query('SELECT id FROM public.objects'),
  );
  expect(rows.rows).toEqual([]);
});
```

## Correlation ID convention (X-Request-ID)

One request id must survive the whole path so a user-reported problem can be traced end to end:

1. Client may send `X-Request-ID` (opaque token, at most 128 chars, letters/digits/`-`/`_`/`.` only). API accepts it or generates a UUIDv4 when absent or invalid.
2. API echoes it in `meta.request_id` on success and `error.request_id` on failure (canonical-contracts.md error envelope).
3. API logs and downstream calls carry the same id. Work queued for the import worker stores it in the job payload; worker logs use it.
4. Every `audit_events.request_id` written for that request stores the same value.

M3 must test: a supplied `X-Request-ID` round-trips through the API response envelope into `audit_events.request_id`; an import job executed by the worker keeps the originating request id in its audit rows; a missing or malformed header still produces a server-generated id that appears in both the response and the audit row.
