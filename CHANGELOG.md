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

## M3: Import pipeline end to end (2026-11-10) PASS WITH NOTES

Lanes: db, api, mig, web, qa (Devin), with orchestrator fixes. Tickets BC-012, BC-013, BC-014, BC-015, BC-016, BC-017, BC-033. Commits b8daa47 (backend), f7cf7b1, e68ea11 and fb248c0 (deploy), 2b68dd9 (web).

What was built
- Import runtime: migration 0004 adds import metadata, a unique lineage row per staged row (each row lands exactly once), relation intents with quarantine, and a worker queue that holds IDs only and is claimed with SKIP LOCKED.
- Import worker: profile, validate and execute tasks with batch commits, crash resume (F08 reaches exactly 25 objects), and quarantine of orphan relations (F04).
- API: import endpoints (create, upload, complete-upload, mapping, validate, approve, execute, status, reconciliation) wired to Postgres and an S3-compatible artifact store. Production tenancy resolves the workspace from a directory table through a read-only role.
- Mapping: allowlisted, versioned transforms; the model may propose a mapping, compiled code validates it and performs every write. Approval tokens are stored as hashes only.
- Web: validation, approval, progress and reconciliation screens, a typed API client with idempotency keys and request IDs, and a contacts and companies workspace with keyboard navigation and a detail panel showing source lineage. A development-only token route returns 404 outside development.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each.
- `pnpm test:contracts`, `pnpm test:integration` (20 import end-to-end tests, worker 3, API 4, db 51), `pnpm test:security`, `pnpm fixtures:verify`: all pass. Mutation spot-check passes.
- Web: 29 unit tests, `next build`, Playwright 6 passed with axe checks on each screen. UI package 6 tests.

Railway deploy check (private, no public domain)
- Services api, worker and a mock OIDC issuer on Postgres 18, plus bucket bc-staging-artifacts. All moved to US East to match decision D-001 (they had been created in EU West).
- Staging smoke run inside the api container: one synthetic F01 import went from upload to COMPLETE, 2 parsed, 2 imported, reconciliation balanced.
- Worker logs: every line carries a request ID, 0 errors, 0 server errors.
- One live model call (`gpt-6-luna`, 18 tokens): OK.

Notes
- Bugs found in review and fixed: `findPriorImportBySha` used an ambiguous column and stopped every import at SCANNING; the worker integration tests pointed at the wrong fixture folder and never ran; `ajv-formats` was used but not declared; tests shared one tenant and polluted each other's counts; the seeded owner had no grants and got 403 on everything.
- `railway.json` is ignored by Railway, so the start command lives in the Dockerfile and `scripts/railway-start.sh` (api migrates, sets up roles, then serves; worker only runs the worker).
- The CI MinIO artifact test is skipped in CI for now.
- Web screens are still plain. A brand and UI kit (colors, logo, motion on top of the MIT twenty-ui parts) is being built in a separate lane and will be wired into every screen after it is checked.

## M4: G1 gate, import to workspace evidence (2026-11-10) PASS

Lanes: qa (Devin), with an orchestrator fix. Ticket BC-018. Commits a82f509 (gate and fix), e13fc63 (G1 report), and the staging smoke update.

What was built
- `pnpm test:g1` runs fixtures F01 to F13 through the API and worker, the restart and replay tests, two-tenant isolation (F10) and a 100,000 row stress import, then writes `tests/g1/G1-REPORT.md` and `g1-report.json`. The report can only say PASS from recorded results: a fixture with no recorded test, a failed test or any row where parsed does not equal imported plus quarantined plus skipped makes it FAIL.
- New tests: F07 (decompression limit, unsafe archive paths, oversize upload with HTTP 413, oversize XLSX), F08 (worker killed after batch 2, resumes to exactly 25 objects), replay (profile and validate twice give identical hashes, execute retried with the same key returns the stored response, worker killed mid-execute then replayed ends at 25 objects).

G1 evidence (local, 2026-11-10, commit a82f509)
- F01 to F13: all PASS with fixture hashes recorded. 33 assertions, 0 failed.
- Stress: 100,000 rows imported in 121 seconds, peak memory increase 257 MB, silent loss rows 0.
- Two-tenant isolation: PASS. Reconciliation mismatches: none.
- Other gates: lint, typecheck, unit (all tasks), contracts (API 110), integration (db 51, API 4, worker 3, root 18, stress file env-gated), security 16: all pass.

Railway deploy check (private, no public domain)
- api and worker redeployed. Staging smoke inside the api container: 2 fresh rows, 2 imported, reconciliation balanced. Worker log lines carry the request ID; 0 errors and 0 server errors in api and worker logs.
- One live model call (`gpt-6-luna`, 18 tokens): OK.

Notes
- The first stress run failed: the worker ran one unindexed lookup per row to check for key collisions, which is quadratic and timed out at 10 minutes. Fixed by reading existing keys once per execute run and checking rows against that set. This was the only real bug found by the gate.
- The first Railway smoke re-sent the M3 file and the worker correctly skipped both rows as a duplicate artifact (F09). The smoke now generates unique rows each run.
- The G1 exit list also asks for a signed human review of the mismatch report. The report shows no mismatches; the owner's sign-off is still outstanding.
- G1 numbers come from one local machine and do not stand in for production capacity.

## M5: CRM, pipeline, segments, campaigns (2026-11-10) PASS

Lanes: db, api, web (Devin), with orchestrator fixes and the demo seed. Tickets BC-020, BC-021. Commits 0b51d78 (storage and routes), d0ee93c (demo seed), 1114f4a, c352191 and 1a22477 (web), plus the smoke update.

What was built
- Storage: `count` and `aggregate` on the object repository (parameterized SQL, field names validated), and CRM object types (lead, pipeline, segment, view, campaign, activity) plus their relation types in the seed. No new tables.
- API: the seven CRM routes. Pipelines, deal stage moves with optimistic version check (a stale move returns 409 with the current deal, an unknown stage returns 422), segments with a validated filter AST and deterministic member paging, saved views, and metrics with a plain definition, window, timezone and source coverage. Money metrics return no total when currencies are mixed and never invent missing data.
- Web: pipeline board and list (drag and keyboard moves, rollback, 409 banner with Refresh and Reapply), segment builder with a plain-words summary, campaigns with "Not tracked yet" when there is no performance data, saved views on the contacts table, home metric cards linking to their records, and a header with the active page marked.
- Demo workspace (D-006): `pnpm db:seed:demo` loads 12 companies, 120 contacts, a Sales pipeline, 40 deals, 25 leads, 3 segments, 3 campaigns and 30 activities. Synthetic, reserved example domains, tagged `source_ref.demo`, deterministic, safe to run twice.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each.
- API contract 138, API integration 8 (real Postgres, two tenants), db integration 57, worker 3, root integration 18, security 16: all pass.
- Web: 81 unit tests, `next build`, Playwright 13 passed with axe checks on pipeline, segments, campaigns and home.

Railway deploy check (private, no public domain)
- api redeployed; CRM types seeded on staging. Smoke inside the api container: import 2 of 2 balanced, then pipeline create, deal move (version 2), stale move 409, unknown stage 422, segment with 3 members, open deals metric 1 with coverage 1.
- 0 errors in api and worker logs. One live model call (`gpt-6-luna`, 18 tokens): OK.

Notes
- The web lane stalled twice on its first long brief and the db lane stalled once. The orchestrator finished the db work and split the web brief into three small ones, which all completed.
- The web lane's e2e tests passed only because of a gitignored env file. Playwright now sets the mock env explicitly, so a clean checkout passes.
- The mock API appended the currency to money metric definitions but the real API did not. The API now does too, so the web client formats real data correctly.
- Metric definitions used the field name `amount_minor`. Reworded in plain words in the API and the mocks.
- The pipeline for deal moves is the tenant's oldest pipeline, because deals have no pipeline field yet. Several pipelines per workspace need a deal schema change.
- Web screens run against mock data in tests and demos; the web app is not deployed to Railway.

## M6: Assistant, export, settings (2026-11-10) PASS WITH NOTES

Lanes: db, api, web (Devin), with orchestrator fixes. Ticket BC-022 plus the export and access parts of the CRM spec. Commits ccc1360 (contract v9 and storage), e49935d (api), 401d1e1 (web), and the retrieval fix.

What was built
- Assistant (read-only, grounded): code searches only records the caller may see (question words against text fields, plus records of any type the question names), then makes one model call with the records inside a labelled data block and a rule that text in records is never an instruction. Every cited id must be a retrieved record, otherwise it is dropped and the assistant abstains with a plain reason. No records means no model call. Limits: 10 questions a minute per person and a daily cap per workspace. The assistant code only has read access, and a test scans it to keep it that way. Logs hold a hash of the question, counts and token use, never the question or record values.
- Export: a zip with manifest.json (counts, schema versions, file hashes), as JSON lines or one CSV per record type, with optional schema and relations. CSV cells starting with = + - @ are escaped. Download uses a short-lived link, and exports are stored under the workspace's own prefix, so other workspaces get 404.
- Settings: Export, Team and access (read-only, capabilities in plain words, no identity values) and an Activity log with a Who column. The audit API now returns `actor_id`.
- Web: Ask screen with sources that open the record, abstain messages in plain words, and the three Settings tabs.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each. API unit 99, contract 154, API integration 10 (real Postgres), db integration 58, worker 3, root integration 18, security 16.
- Web: 103 unit tests, `next build`, Playwright 19 passed with axe checks on Ask and each Settings tab.

Railway deploy check (private, no public domain)
- api redeployed with the model key and `MODEL_PROVIDER=openai`; demo workspace seeded on staging. Smoke inside the api container: import 2 of 2 balanced, CRM flow (409 and 422 as expected), assistant question "Which deals are open and what are they worth?" answered with 7 citations that all resolve to real records, export downloaded with a matching sha256, members and audit returned (audit has actor_id).
- 0 errors in api and worker logs. One live model call for this milestone.

Notes
- The first live smoke abstained with "no evidence" because retrieval only matched field values, so "which deals" found nothing. Retrieval now pulls records of any type the question names. The stub-based tests had not caught this; the live check did.
- The first Railway smoke run also showed the model path was off by default (`MODEL_PROVIDER` must be `openai`). Documented in `apps/api/src/main.ts`.
- Export relations list `relation_type_id` as a UUID, because no port resolves a relation type id to its key yet, and relations are collected one object at a time. Both are fine at the 200,000 object limit but slow at that size.
- The export to re-import round trip into a clean workspace (from the portability spec) is not automated yet. It is on the M7 list.
- Role editing is not built. Roles are changed by the workspace owner outside the app for now.
- Adversarial coverage is by unit and contract tests with stub models (injected instructions in notes, another workspace's ids). Real model behaviour was checked only by the one live question.

## M7: G2 evidence and release readiness (2026-11-10) PASS WITH NOTES

Orchestrator only (no lane needed: evidence scripts and one test). Tickets BC-023 and BC-034 (local parts).

What was built
- `pnpm test:g2` (`scripts/g2-report.mjs`): runs the real suites and writes `tests/g2/G2-REPORT.md` and `g2-report.json` with the command, exit status and counts for each check. A row passes only when its command exited 0.
- Performance probe (`scripts/g2-perf.mjs`): starts the real API against local Postgres with 50,000 extra synthetic contacts, drives list, read, filtered list and create with 8 concurrent clients, and records p50/p95/p99. All p95 values were under 13 ms against the runbook targets of 500 ms read and 800 ms write. The extra rows are deleted afterwards.
- Restore rehearsal (`pnpm restore:rehearse`): `pg_dump`, restore into an isolated database, per-tenant row counts for all 26 tenant tables compared (0 mismatches), RLS checked in the restored copy (0 rows without tenant context, one tenant with it), copy dropped.
- Round trip test (`tests/integration/imports/export-roundtrip.test.ts`): import F01 into workspace A, export A as a csv_bundle, verify every file hash in the manifest, import the exported contact file into a clean workspace B, and compare records. Passes.
- Docs: restore procedure and rollback added to `engineering/deployment-runbook.md`; dated evidence log added to the release checklist and test plan.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each. API contracts 154, API integration 10, security 16, root integration 48 passed and 1 skipped (stress, env-gated), Playwright 19 passed.
- `pnpm test:g2`: all seven rows PASS.
- Railway was not redeployed: no API or worker code changed since the M6 deploy, so no second model call was spent.

Notes (what is NOT proven)
- G2 is evidenced for the automated criteria only. No usability study with real people has been run, and no screen-reader pass. The five browser journeys run against the in-repo mock API; the same flows run against the real API and Postgres in the API integration suites and on Railway in the smoke, but there is no browser-to-real-API run (the web app is not deployed and has no sign-in wiring yet).
- The restore drill is local. Production PITR, Railway backup restore, and any RPO or RTO commitment are not demonstrated. A newer `pg_dump` client than the server prints a harmless `transaction_timeout` error that the script tolerates and records.
- Performance numbers come from one Mac with the load generator on the same machine. Repeat on staging before quoting.
- The round trip re-imports record data only. Relations are not re-imported, and relation types still appear as UUIDs in exports (carried from M6).
- Release checklist items that need the owner remain open: ADR ratification, security approval, D-003 identity provider, data policy, G1 mismatch sign-off.

## M9: UX polish (2026-11-10) PASS WITH NOTES

Lanes: webA, webB, webC, webD (Devin) plus orchestrator. The design lane stalled twice with no output, so the orchestrator wrote the shared brand parts and the backend support. Issues #1 to #21.

What was built
- Backend support for real undo (contract v10 and v10.1, migration 0005): `GET` and `PATCH /v1/me/preferences` (tour seen, theme, text size, saved per person), `GET /v1/imports` (history), `POST /v1/objects/{id}/restore`, and `POST /v1/imports/{id}/rollback` (archives the records an import created and keeps any a person edited since; a repeat call returns the same answer; one audit event).
- Shared parts in `@bc/brand`: dialog, confirm dialog that names what will happen, toast with Undo, error panel with Retry and Copy details, copy button and short id, skeleton loaders, breadcrumbs and page header, help tip, key chips, dark theme and text size (saved on the server, no flash on load).
- First-run guided tour (#1): five calm scenes drawn in SVG and CSS, keyboard and screen reader friendly, skip on every scene, replay from Help, still frames under reduced motion. Shown once per person, saved on the server.
- App shell (#4, #9, #12, #16, #17, #18, #21): quick search, command palette (Ctrl or Cmd+K), shortcut sheet (`?` and `g` chords), notification bell for long imports, help menu, appearance menu, page titles announced on navigation, session timeout warning with a stay signed in button.
- Import flow (#2, #3, #5, #6, #7, #11, #15, #19): sample CSV files and a what columns do I need panel, a resume card for unfinished imports, a duplicate warning before approval, Undo for imports (toast and a confirm step), friendly error panels, skeletons, copy buttons.
- List screens (#2, #5, #6, #8, #10, #13, #14, #15, #17, #19, #20): empty states with one action, skeletons, optimistic deal moves with Undo, bulk select with a floating action bar and a confirm that names the count, column and density choices, filter bar, confirm dialogs with specific verbs, copy buttons, help tips on jargon.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each. Brand 45, web 175 unit tests, API contracts 160, API integration 11, root integration 50 passed and 1 skipped, security 16.
- Playwright: all specs pass in the main tree, including a sweep of every main screen in dark mode with the largest text and at 375 px width (axe no serious problems, no sideways scroll). `pnpm test:g2` passes all rows; its report was regenerated.
- Screens were also checked by eye: the first screenshots showed a clipped header and a bright focus ring around the whole page in dark mode. Fixed (icon-only bell, shorter header, no ring on programmatically focused containers) and a button style leaking into the palette rows.

Notes
- Parallel Devin installs damaged the shared `node_modules` partway through, which made one lane report 60 unit failures that were not real. Tests were rerun in the main tree after the damage was repaired.
- Import rollback keeps records edited after the import, and also keeps a record that was archived then restored (its version moved). Rollback only works for finished imports.
- Saved views: the API can only create and list them, so rename and delete are not offered (#8 is partly done: filter bar, save and switch).
- No export job list exists, so the bell shows imports only.
- Bulk Add to segment is not offered because segments are rule based; bulk actions are archive, copy emails and export selected.
- The tour and shell were checked with the mock API. Nothing here was deployed to Railway, and the web app is still not deployed. No usability study with real people has been run.

## M8: Real sign-in and a deployed web app (2026-11-10) PASS WITH NOTES

Lane: webE (Devin) plus orchestrator. Closes the gap M7 listed: the web app only ran against a mock API and could not be signed into. Contract v11, migration 0006.

What was built
- Sign-in with OpenID Connect (authorization code with PKCE, no new dependency, provider chosen by environment variables). Login page, callback, session timeout that follows the real token, 401 sends the person back to sign in.
- First sign-in creates a workspace: `GET` and `POST /v1/workspaces` outside the tenant context. The list comes from the private directory for the verified identity, creation provisions the tenant with the caller as owner in one transaction (all CRM types published), at most three per person, names are validated. Workspace picker when someone has more than one, account menu with switch workspace and sign out.
- Same-origin proxy: the web app forwards `/v1/*` to the API, so the browser needs no CORS. Health route for the host.
- Web deployed to Railway staging as a private service (`Dockerfile.web`, no public domain). The API and worker were redeployed with the new code.
- A real-stack browser test (`pnpm --filter @bc/web test:e2e:real`): real browser, real web app, real API, import worker, Postgres, MinIO and the mock issuer. One person signs in, creates a workspace, sees the tour, uploads a CSV, accepts the suggested mapping, imports, finds the contacts, reloads, signs out and is locked out; a second person cannot see the first person's workspace.

What the real-stack test found and fixed (the mock-only tests had hidden all of these)
- The first-run tour never appeared after sign-in because preferences loaded before a workspace was chosen.
- The browser never sent the file bytes to storage; it asked for an upload link and went straight to "upload complete".
- The server never produced suggested mappings (the deterministic proposer existed but nothing called it), and the web's fallback guess treated a Stage column as a deal. The worker now proposes a mapping per table, and the fallback prefers contact for people columns.
- The mock issuer puts its issuer id in the token audience for browser sign-in, so the API now accepts a comma separated `OIDC_AUDIENCE` list. A real provider gets exactly one value.

How it was checked (2026-11-10)
- Local: lint, typecheck, unit tests 12 of 12 tasks each; web 223 unit tests; API unit 103, contracts 160, integration 12 (including create-workspace, isolation, the 3-workspace limit); root integration 50 passed and 1 skipped; security 16; Playwright 58 passed in mock mode and 2 of 2 in the real-stack run.
- Railway (private): `staging-smoke-web.mjs` from inside the network: web health, login page, proxy returns the API's 401, a new identity creates a workspace with 9 types and a fresh tour, listing returns it, another identity gets 403. The existing `staging-smoke.mjs` also passes (import now reaches MAPPING_PROPOSED with suggestions, CRM, one live assistant question with 7 resolving citations, export, members). 0 errors in api, worker and web logs.

Notes (not proven or not done)
- The issuer is still a mock that signs in anyone. Because of that nothing is exposed publicly. Real sign-in needs D-003 (identity provider) decided; swapping it is configuration only (issuer, client id, audience).
- Because the web service is private, the sign-in screens were checked locally with the real stack, not through a browser on Railway.
- Browser uploads go straight to the storage bucket, so the Railway bucket needs a CORS rule allowing PUT from the web origin. Not configured or checked yet.
- Only one journey runs on the real stack; the other screens still run against the mock API.
- No usability study with real people. Role editing, invitations to join an existing workspace and workspace deletion are not built.
- The design of the mapping suggestions is deterministic name matching, so unusual column names still need a manual choice.

## M10: Trust, integrations and phones (2026-11-10) PASS WITH NOTES

Lanes: db10, api10, conn, recA, setB, mobile, qa10 (Devin) plus orchestrator. Contract v12 (with v12.1 and v12.2), migration 0007. Detail in [engineering/m10-trust-and-integrations.md](engineering/m10-trust-and-integrations.md).

What was built
- Field history with real before and after values: every create, update, archive and restore stores a full snapshot (`object_versions`); history is the diff of neighbouring snapshots. Records that existed before 0007 get one snapshot of their current state.
- Where did this value come from: `GET /v1/objects/{id}/lineage` returns, per field, the import, file, table, row and mapping that wrote it, or the person who last edited it. The record panel shows it on a Source tab.
- Relationship graph: `GET /v1/objects/{id}/graph` (one or two hops, at most 100 records) and a Connections tab with a keyboard reachable SVG graph and a plain list beside it.
- Safe custom fields: `POST /v1/custom-fields` adds a `cf_` field (text, number, date, yes or no, pick from a list) by publishing a new type version through the type system and moving the workspace's records to it. Admins only, names and choices validated, one at a time per type.
- Customer API keys: read or write scope, shown once, stored as sha256, revocable, last used time. Read keys only get read access, and no key can do workspace admin. Rate limited.
- Signed webhooks: endpoints per workspace for CRM events, HMAC signature over timestamp and body, test send, delivery log, retries at 30 s, 2 min, 10 min, 1 h and 6 h. Private, loopback and link-local addresses are refused. Signing secrets are sealed with AES-256-GCM (`BC_SECRET_KEY`).
- First connectors: HubSpot and Pipedrive contact and deal exports are recognised by their column headers and get a ready mapping. The map step says which tool the file came from.
- Bring your own model key: a workspace admin can set an OpenAI key; it is sealed, only the last four characters are ever shown, and the assistant uses it for that workspace.
- Phones: a menu button and sheet replace the header links under 768 px, a stage picker replaces drag on the pipeline board, one column layouts, 44 px tap targets, no sideways scroll at 375 and 390 px.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`: 12 of 12 tasks each. Web 253 unit tests, brand 46, API contracts 184 and integration 12, db integration 74 passed and 1 skipped, worker integration 4, root integration 58 passed and 1 skipped, security 18 (RLS on every new table, role grants).
- Mutation spot check: letting a read key write was caught by both the API contract and integration suites.
- `pnpm test:g2` passes all 8 rows: Playwright 78 of 78 in mock mode (including a phone spec at 375 px and axe on every settings tab), 2 of 2 on the real stack, API contracts 184, API on real Postgres 12, security 18, recovery 6, load probe, restore rehearsal.
- Load probe with 50,536 records, 300 requests each at concurrency 8: p95 list contacts 8.1 ms, read contact 6.3 ms, filtered list 49.9 ms, list deals 7.2 ms, create 19.4 ms, 0 failures. Earlier runs on the same machine under heavy swapping measured up to 174.5 ms for the filtered list, still under the 500 ms read limit.
- The first G2 runs failed only in the browser rows. Two causes, both in the test setup: the mock and real runs each rewrote `next-env.d.ts` for their own build folder, which made the dev server reload the login page in a loop; and first visits to a page compile on demand, which timed out while the machine was swapping. Fixed by writing that file before each run, warming every route first, and allowing one retry (a retried pass shows as flaky in the summary; the passing run had none).
- Screens checked by eye at phone width. Fixed from the screenshots: the menu button sat left, help marks and checkboxes were oversized, a command button label did not match its visible text.

Railway deploy check (private, no public domain, 2026-11-10)
- One `BC_SECRET_KEY` set on api and worker without printing it; `WEBHOOK_ALLOW_INSECURE=0`. api, worker and web redeployed; the api start applied migration 0007 (1 applied, 6 skipped).
- `staging-smoke.mjs` passes: import to MAPPING_PROPOSED and complete, CRM, one live assistant question (the milestone's one model call, 7 citations), export, members. `staging-smoke-web.mjs` passes: web health, login page, proxy 401, workspace create with 9 types, isolation.
- M10 probe from inside the network on the synthetic seed workspace: an edit shows in history with its before and after name, lineage and graph return 200, a read key can read (200) but not write (403) and stops working once revoked (401), a webhook to a private address is refused (400), the model key status returns 200. The probe archived its records afterwards. 0 error lines in api, worker and web logs.
- Not checked on Railway: adding a custom field (it cannot be removed, so it was not added to the shared staging workspace) and a real webhook delivery to an outside address.

Notes (not proven or not done)
- Custom fields can be added but not renamed or removed. The order of custom fields follows the stored field order.
- Each create now takes a short per-type lock to keep versions in order; the load probe above includes it.
- A workspace key sends that workspace's data to the provider under the customer's own account. Data-use policy for that (O-006) still needs sign off.
- On phones the pipeline list hint text is clipped and the bell badge sits slightly off in the menu sheet.
- Only HubSpot and Pipedrive exports are recognised, from files; there is no live sync with either.
- Nothing is public. The issuer is still a mock, so all Railway services stay private.


## M11: Governed, connected, one-click (2026-11-10) PASS WITH NOTES

Decision D-010 widened this milestone after the owner compared the product with efficiencysprint.com. Four waves, each checked, pushed and deployed privately before the next one started: 11a members and lifecycle, 11b governed AI workforce and live management, 11c connectors and readiness report, 11d one-click setup and playbooks. Contract v13 to v16, migrations 0008 to 0011. Detail in [engineering/m11-members-retention.md](engineering/m11-members-retention.md).

### Wave 11a: members, invitations, workspace lifecycle, retention (2026-11-10) PASS WITH NOTES

Lanes: dbA, dbB, api11, web11, qa11 (Devin) plus orchestrator. Decisions D-007 (Auth0), D-008 (AI data terms), D-009 (retention) recorded first.

What was built
- Four standard roles in every workspace (owner, admin, member, viewer), seeded by one SQL function so new and existing workspaces match. New owner-only capability `workspace:owner`; API keys can never use it.
- Members: list with role and invitation email, change a role, remove a person. The last owner can never be demoted or removed. Removing someone also revokes the API keys they made and switches off their webhooks.
- Invitations by link: admin picks an email and a role (never owner), copies a single-use link that expires in 7 days. No email is sent. The token is stored only as a hash, lives in the link fragment so it never reaches server logs, and every bad token gets the same answer. Accepting is rate limited.
- Workspace deletion by the owner with the exact name typed. The workspace is unreachable at once and its data is removed after 30 days by a database function that covers every table with a tenant id.
- Retention job in the worker: uploaded files older than 30 days are removed from storage, unfinished imports older than that are cancelled, audit events older than 365 days are pruned, due workspaces are purged. Settings shows the policy in plain words and how many uploads wait for removal.
- AI switch per workspace (off means the assistant answers "AI is turned off" before any model call) and a required consent tick when a workspace adds its own model key.
- Custom fields can be renamed and archived; archived fields keep values and history and refuse new writes.
- Auth0 readiness: an issuer with a trailing slash is accepted, optional audience on sign-in, standard or Auth0 style logout, and a step by step guide for the owner in [engineering/auth0-setup.md](engineering/auth0-setup.md). Bucket CORS is set at API start when origins are configured (needed for browser uploads once the web app is public).
- Phone fixes carried over from M10: pipeline hint text no longer clipped, bell badge placed correctly in the menu sheet.
- Settings has Members, Workspace and AI tabs and a new invite page.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`, unit tests: 12 of 12 tasks each. Web 276 unit tests, brand 46, API unit 150, contracts 214, API on Postgres 12, db 32 unit and 106 integration (1 skipped), worker 25 unit and 4 integration, authz 10, security 22, root integration 73 (1 skipped) including 16 new end to end member, invitation, delete, purge and retention tests.
- Mutation check: removing the last-owner guard made 3 tests fail.
- `pnpm test:g2` passes all 8 rows: Playwright 89 of 89 in mock mode, 2 of 2 on the real stack, load probe with 50,536 records (p95 list contacts 17.3 ms, read 23 ms, filtered list 152.4 ms, list deals 15.5 ms, create 52.7 ms, 0 failures; create was 19.4 ms before this wave because every request now also checks that the workspace is still active, still far under the 800 ms limit).

Problems found while building
- The audit table refused every delete, which would have made both the 365 day pruning and the workspace purge impossible. Migration 0008 now lets the owner role delete audit rows only when it sets an explicit retention flag in its own transaction; the runtime role has no delete grant and updates are still always refused. Tested.
- The migration runner drops any line that is only `END;`, which broke a function body; written on the same line as other text and noted in the migration.
- A parallel lane re-linked `node_modules` and broke Next.js resolution (as in M9). Repaired with a frozen offline install; the lockfile did not change.
- The first G2 runs after this wave were clean; browser rows keep the warm-up and next-env fixes from M10.

Railway deploy check (2026-11-10)
- api, worker and web redeployed; the api start applied migration 0008; the worker got the migrator connection (as a reference to the api variable) so its retention job runs (it logged "retention job started"). 0 error lines in api, worker and web logs.
- `staging-smoke.mjs` passes including a new M11a step (four roles, AI setting, retention policy). One live assistant question (the wave's one model call, 7 citations).
- End to end probe from inside the network with two synthetic identities, all 11 checks passed: invitation created with the token only in the link fragment; a wrong token and a reused token both get 404; the guest accepts and sees the workspace; a member can read but not manage; role change to viewer blocks writes; owner demotion allowed only because a second owner exists; removal ends access; a throwaway workspace refuses a wrong name (400), deletes with the right name (purge date 30 days out) and is then unreachable (404); turning AI off makes the assistant answer AI_DISABLED (403) and turning it on again restores it.
- The smoke test first failed with 403 because the demo workspaces were seeded under the issuer's internal address while the API had been set to trust its public address.
- Found, not caused by this wave: the `web` and `oidc` Railway services had public addresses, and the web address answered HTTP 200 with the mock sign-in that lets anyone in, against D-005. On the owner's go both domains were deleted (Railway now answers 404 for both), and the API's `OIDC_ISSUER` was set back to the private address `http://oidc.railway.internal:8080/default`, which matches the original seeded owners. Both smoke tests pass again on that setup. Nobody can sign in from a browser until Auth0 is configured; that is intended.
- The first API start wrote a bucket CORS rule for `http://localhost:3000` because no origin was configured. Fixed in code (no rule unless an origin is configured); the existing localhost rule on the staging bucket is harmless but still there.

Notes (not proven or not done)
- Invitation links point at the web address in `WEB_PUBLIC_URL`. Staging has no public address yet, so links only work inside the private network until Auth0 is configured and a domain is added.
- If an Auth0 access token has no `email` claim the invitation email check is skipped; the single-use link is then the only credential. Auth0 only puts email in access tokens through a namespaced claim, so this is expected.
- A deleted workspace cannot be restored in this wave.
- Retention and purge were tested on synthetic data with the memory artifact store; the real bucket delete and CORS call are not verified against the Railway bucket yet.

### Wave 11b: governed AI workforce and live management (2026-11-10) PASS WITH NOTES

Lanes: db12, api12, web12, qa12 (Devin) plus orchestrator. Contract v14, migration 0009. Detail in [engineering/m11b-governed-agents.md](engineering/m11b-governed-agents.md).

What was built
- Typed plans. A plan is 1 to 25 steps of four kinds only: create a record, update fields of a record, move a deal to another stage, link two records. Archive, delete, email, import, schema and setting changes cannot be expressed at all. Compiled code validates every step before it is stored (record exists, version recorded, stage belongs to the pipeline, data passes the type schema, the proposer holds the needed capability).
- Approval queue. A member proposes (capability `agent:plan`); an admin or owner approves (`agent:execute`). Each plan shows a before and after for every step as it would apply today. Approval is bound to a hash of the steps, so a plan cannot change between what was shown and what runs; a tampered plan is refused and stays open. All steps run in one transaction: any failure (a record changed since, a validation error, a missing capability) rolls everything back and the plan is marked failed with a short reason. Plans expire after 24 hours; at most 50 are open per workspace.
- Undo. A finished plan can be undone once: created records are archived and created links removed, updated and moved records get their old values back, each only when nothing changed them since; a step that cannot be undone safely is skipped and listed.
- Delegation limits. Per step kind, an admin sets approve (default), auto (runs at once under the proposer's own capabilities, up to a daily limit, default 20, then queues) or never. API keys can propose but never approve, reject, undo or change limits.
- Assistant drafts plans. "Propose changes" in Ask sends the instruction to the model, which returns typed steps; compiled code validates them like any other plan and refuses any record the assistant was not given. The model never executes anything, uses the workspace's own key when set, and is blocked when an admin turned AI off.
- Action log (what, where, when, under whose authority) and a live management page: people with role and activity, agent work counts, imports, record changes and recent activity over 7, 30 or 90 days.
- UI: Approvals page with a pending badge in the header and phone menu, Overview page, Agent tab in Settings, Propose changes tab in Ask.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`: 12 of 12 tasks. Web 297 unit tests, brand 46, API unit 172, contracts 249, API on Postgres 12, db 32 unit and 120 integration (1 skipped), domain 15, security 29, root integration 90 (1 skipped) including 16 new end to end plan tests.
- Mutation check: skipping the plan-hash guard made tests fail in both the contract and the end to end suites.
- `pnpm test:g2` passes all 8 rows: Playwright 98 of 98 in mock mode, 2 of 2 on the real stack, load probe with 50,536 records (p95 list contacts 23.9 ms, read 11 ms, filtered list 112.2 ms, list deals 14.6 ms, create 40.7 ms, 0 failures).

Problems found while building
- The shared test harness seeded the CRM types for every test, which broke three older suites; types are now seeded only when a test asks for them.
- Two qa tests assumed the wrong list shape and one assumed a 404 where the API answers 400 with the step named (the same answer for a missing and a foreign record). Tests fixed, API kept.
- The OpenAPI file still listed three unimplemented agent paths from the first contract (preview, execute, executions); removed so the spec matches the product.

Railway deploy check (private, 2026-11-10)
- api, worker and web redeployed; the api start applied migration 0009. `staging-smoke.mjs` passes including the new m11b step.
- End to end probe from inside the network with a member and an owner, all checks passed: member proposes a rename and sees a before and after; member cannot approve (403); admin sees the pending count, approves, the record changes and its history shows the change; a second approve is 409; undo restores the name and a second undo is 409; a plan with a stale version fails cleanly and changes nothing; an archive step cannot be expressed (400); an auto rule with a daily limit of 1 runs the first plan at once and queues the second; the action log and management summary reflect it. The probe archived its record and removed its guest member afterwards.
- The live model check found a real bug the fake-model tests could not: OpenAI rejected the plan schema (HTTP 400, free-form objects are not allowed in strict mode) and the API turned that into a 500. Record fields now travel as field/value lists converted back in code, a unit test walks the schema against the strict rules, and a provider failure is a clean 503 "The assistant could not be reached right now. Nothing was changed." After the fix the assistant drafted a one step plan from a plain sentence, an admin approved it and it applied. Two live model calls were made for this wave (the smoke test's question and the plan draft), plus one failed one before the fix.

Notes (not proven or not done)
- Plan drafting was checked live once on staging with a one step instruction; plan quality over many instructions is not measured, and a plan is only as good as the instruction.
- Previews show what a plan would change today; a plan that waits a day may fail because a record moved (it then fails cleanly and changes nothing).
- The proposer's capabilities are checked at proposal and the approver's at approval; there is no separate identity per agent yet.
- Auto-run plans run under the person who proposed them, so auto is as powerful as that person's own edits; restricted to the four reversible step kinds and a daily limit.

### Wave 11c: connectors and readiness report (2026-11-10) PASS WITH NOTES

Lanes: db13, api13, conn13, web13, qa13 (Devin) plus orchestrator. Contract v15, migration 0010. Detail in [engineering/m11c-connectors-readiness.md](engineering/m11c-connectors-readiness.md); owner setup steps in [engineering/connectors-setup.md](engineering/connectors-setup.md).

What was built
- Read-only connectors for HubSpot and Pipedrive. An admin connects with the provider's own consent page (single-use state, tokens sealed at rest, never returned or logged). "Sync now" queues a run; the worker pulls contacts, companies and deals and writes them as files in exactly the layout of the provider's own export, then creates one normal import per file. Detection, mapping presets, checking, approval, undo and "where did this value come from" are reused unchanged, so nothing about trust is special-cased. Disconnect clears the tokens and tries to revoke them at the provider.
- Failure behaviour: an expired token is refreshed; a rejected connection fails the run with "Reconnect it" and marks the account; rate limits and server errors retry after 1, 5 and 15 minutes, then fail. Error text is always a fixed plain sentence, never the provider's reply.
- Readiness report (Settings is not needed, it has its own page): six areas (data quality, pipeline hygiene, connections between records, freshness, ownership and access, AI readiness) scored 1 to 5 by fixed rules, each with the numbers behind it, up to five example records, a Fix now / Next / Leave recommendation and, where it can, a link to the filtered list. Reports can be saved to show a trend. The same data always gives the same levels.
- UI: Connections tab in Settings, a callback page, a Readiness page in the header and phone menu, a pointer from the import screen.

How it was checked (local, 2026-11-10)
- `pnpm lint`, `pnpm typecheck`: 12 of 12 tasks. Web 324 unit tests, API unit 214, contracts 275, API on Postgres 12, db 133 integration (1 skipped), migration-core 110, worker 37 unit and 10 integration, domain 15, security 34, root integration 101 (1 skipped) including 11 new end to end tests for connect, sync, failures, isolation and readiness.
- `pnpm test:g2` passes all 8 rows: Playwright 106 of 106 in mock mode, 2 of 2 on the real stack, load probe with 50,536 records (p95 list contacts 9.4 ms, read 5.4 ms, filtered list 48.8 ms, list deals 7.3 ms, create 21.1 ms, 0 failures). The readiness query took 260 ms on a workspace with 20,000 contacts; a first version took 35 seconds because of a duplicate-email example lookup, found by the lane's own timing test and fixed.

Problems found while merging
- The new tables had no grants for the runtime role in `dev-roles.sql`; added.
- Three lane tests used wrong names or shapes (queue field name, profile response shape, relation calls without an idempotency key) and one assumed an empty workspace scores "no data" everywhere; the access and plan-count areas always have numbers, so an empty workspace scores 4. Tests fixed to match the real, documented behaviour.
- The API's real provider wiring had been left unwired by its lane (the routes would have reported both providers as unconfigured); wired now, with a test. The `connector_token` secret purpose was missing from the shared secrets type and cast around in five places; added properly.

Railway deploy check (private, 2026-11-10)
- api, worker and web redeployed; the api start applied migration 0010. Probe from inside the network with an owner and a member, all checks passed: both providers listed as not set up on this server (no client ids yet); starting a connection answers 503 "not configured"; a member cannot start one (403); a bad or made-up connection link is refused (400); a sync without a connection is 404; the readiness report on the demo workspace came back in 67 ms with six areas (overall 4, Solid; relationships level 3 "Next"); saving a snapshot works and shows in the history; a member cannot save one. A real sync was not run on staging: that needs a registered vendor app, and the test-only switch that points the code at a mock must never be set on a deployed service.
- The smoke test then showed the assistant answering with a 500: the OpenAI key on staging is now rejected by OpenAI (HTTP 401; it worked about an hour earlier, so it was revoked, rotated or hit its limit). The code was at fault only in how it reacted: a rejected model request returned a 500. It now abstains with "model unavailable" like when no model is set up, with a test. Asking questions and drafting plans stay unavailable on staging until the key in the `MODEL_API_KEY` variable is replaced by its owner.

Notes (not proven or not done)
- Connectors are built and tested against a local mock provider and the fixture exports only. Nothing has been checked against the real HubSpot or Pipedrive: that needs apps registered by the owner (client id and secret, redirect address) and one real account each. Until then the honest claim is "built and tested against a mock". Setup steps are in connectors-setup.md.
- One-way and on demand only: no scheduled sync, no incremental cursor (each sync re-exports and goes through the duplicate-aware import), nothing written back to the provider.
- The connector name is stored on the import job, not on the file record, because the file record's shape is fixed by the contract.
- Readiness levels are fixed rules over counts, not a prediction, and say nothing about whether the data is correct.

### Wave 11d: one-click setup and playbooks (2026-11-11) PASS WITH NOTES

Lanes: db14, api14, web14, qa14 (Devin) plus orchestrator. Contract v16, migration 0011. Detail in [engineering/m11d-setup-playbooks.md](engineering/m11d-setup-playbooks.md).

What was built
- "Set up my CRM": the person drops files and/or ticks a connected provider and clicks once. The browser creates the imports the usual way, then one call groups them into a setup run. From there the server moves each import through mapping, checking, approval and import by itself, but only where fixed rules say it is safe. It is a layer over the normal pipeline: same state machine, same approvals, same audit, same rollback. The code that approves and runs an import was pulled out of the route handlers into shared functions that both the routes and the setup tick call, so the automatic path cannot drift from the human one.
- The rules. A mapping is accepted automatically only when the file has one table, every required field is matched, the lowest match confidence is at least 0.8 (a recognised HubSpot or Pipedrive export counts as 1), and fewer than half of the columns are left out. One spare column (an id, a note) does not stop an import; it is listed under "Good to know" on the result screen. After the checks, the import is approved and run automatically only when at most 5 percent and at most 200 rows have problems. Everything else (a low-confidence match, a missing required field, too many bad rows, a failed check, rows set aside after import, a mapping someone else changed, a person who lost their permission) is listed with a plain reason and a Review button into the usual import screens. Once a person finishes it, the run flips to done on the next tick.
- Result screen: records created by type, imports complete of total, what needs a person, a readiness level, suggested playbooks, and "Undo everything", which rolls back every import of the run with the existing rollback rules (records edited since are kept) and cancels those still waiting.
- Playbooks: reusable checklists tied to a kind of record. Twelve starter ones (respond to a new lead, prepare a discovery call, follow up on a proposal, revive a stale deal, hand over a won deal, review a lost deal, clean up duplicates, fill in missing details, link a contact to its company, check in with a client, launch a campaign, review a finished import) that an admin installs once, custom ones, archive and edit. A run on a record keeps the steps it started with; steps are ticked on a Playbooks page or on the record; the last tick finishes the run. Readiness findings suggest the matching playbook.
- The assistant can propose "start this playbook on these records" as a governed plan step; undo cancels a run nobody has worked on.
- Navigation: Playbooks added; Approvals, Overview, Readiness and Playbooks sit under a Manage menu on narrower desktop widths so the header still fits; the phone menu lists everything.

How it was checked (local, 2026-11-11)
- `pnpm lint`, `pnpm typecheck`: 12 of 12 tasks. Web 337 unit tests, brand 46, API unit 234, contracts 285, API on Postgres 12, db 158 integration (1 skipped), domain 17, security 40, root integration 121 (1 skipped) including 20 new end to end tests for setup runs, the thresholds at their boundaries, undo, permissions and playbooks.
- Mutation check: loosening the invalid-row threshold failed both the unit and the end to end boundary tests.
- `pnpm test:g2` passes all 8 rows: Playwright 115 of 115 in mock mode, 2 of 2 on the real stack, load probe with 50,536 records (p95 list contacts 9.5 ms, read 6 ms, filtered list 117.4 ms, list deals 12 ms, create 48.7 ms, 0 failures).

Problems found while merging
- The orchestrator was stricter than the contract: any unmatched column sent a clean file to review. A plain id column in a clean contact file is now a note, not a stop; files where more than half the columns are unmatched still need a person.
- Automatic actions had no audit events of their own; they now write `auto_mapped` and `auto_approved` setup events (counts only, no values) next to the normal import events.
- A second plan to start a playbook already open on a record was accepted at proposal; it is now refused at proposal.
- Four test expectations assumed the wrong text or timing (the starter install belongs to the tick that finishes the run, so a status read can see the run done a moment before the install); tests fixed.

Railway deploy check (private, 2026-11-11)
- api, worker and web redeployed; the api start applied migration 0011. 0 error lines in api, worker and web logs.
- End to end probe from inside the network on the demo workspace: a clean 12 row file and a file nothing in which looks like a contact were dropped into one setup run. In 36 seconds, with no one touching it, the clean file was mapped, checked, approved and imported (12 contacts; "Left out, no matching field: contact_id" shown as a note), the other file was left for a person with the reason "no mapping suggestion", the run ended "needs review", the readiness level was Solid and three playbooks were suggested from 12 installed starters. Undo removed the 12 contacts, the run showed undone, and a second undo was refused (409). A playbook was started on a record, a second start of the same playbook on it was refused (409), and ticking every step finished the run.
- The probe found two bugs the local tests had not: reading a run after an undo turned it back into done (the rolled back imports are still marked complete), which also allowed a second undo; and the starter playbooks could be missed when a status read was the first to see the run finish. Both fixed with tests (the unit test fails without the guard) and redeployed.
- The OpenAI key on staging is still rejected, so assistant questions and plan drafting stay unavailable there until it is replaced.
- The last G2 run before closing showed the real-stack journey failing once (a first-page-compile timeout on a busy machine; it passes alone and passed on the next full run). The real-stack config now has the same route warm-up and one visible retry as the mock one; the closing run passed all 8 rows with no retry needed.

Notes (not proven or not done)
- Auto-approval is a threshold rule, not a promise of correctness. It can import data that is wrong in a way the checks cannot see, for example a mapping that is confident but not what the person meant. That is why the thresholds are strict, why the whole run is one undo, and why the result screen shows counts, notes and the readiness level.
- The setup loop runs inside the API process (one pass every 3 seconds, safe with several copies because rows are claimed with a lock). If the API is down, runs wait.
- Twelve starter playbooks are plain checklists, not a library of procedures, and make no promise about results.
- One-click with HubSpot or Pipedrive works only after the owner registers apps with the vendors (see connectors-setup.md); until then only files work.

### What M11 did not do (read this before the next step)
- Nothing here is public. Staging stays private; the web and sign-in addresses that had been public were removed on 2026-11-10. Real sign-in needs the Auth0 tenant (D-007); steps are in [engineering/auth0-setup.md](engineering/auth0-setup.md).
- Connectors are tested against a local mock only. Plan drafting by a real model was checked once live; the staging OpenAI key was later rejected and must be replaced before the assistant works there again.
- Legal review of the AI data terms and retention defaults (D-008, D-009) is still open; they are working defaults.
- No usability study with real people has been run on any of the new screens.
