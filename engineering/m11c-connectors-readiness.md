# M11c connectors and readiness

Read-only connectors for HubSpot and Pipedrive, plus a deterministic readiness
report for the workspace. Contract: CONTRACTS.md section [M11c] (v15). Decision
D-010. Migration: packages/db/migrations/0010_m11c_connectors_diagnostics.sql.

This document describes what is built and how it works. For registering the
vendor apps, see [connectors-setup.md](connectors-setup.md).

## What was built

- `GET /v1/connectors` lists both providers with `configured` (false when the
  server has no client id and secret) and the account state when one exists.
  Responses never contain tokens.
- `POST /v1/connectors/{provider}/authorize` starts the OAuth flow for an
  admin. Returns `authorize_url`.
- `POST /v1/connectors/callback` finishes it: consumes the single-use state,
  exchanges the code, seals the tokens and stores the account.
- `DELETE /v1/connectors/{provider}` disconnects: clears the sealed tokens and
  revokes at the provider on a best-effort basis.
- `POST /v1/connectors/{provider}/sync` (Idempotency-Key required) queues a
  sync run. `GET /v1/connectors/{provider}/runs` lists recent runs.
- `GET /v1/diagnostics/readiness` computes the report live and returns the
  last 10 saved snapshots as history.
- `POST /v1/diagnostics/readiness/snapshots` saves the current levels for the
  trend (audit:read).
- The import worker gained a connector loop (`CONNECTOR_ENABLED`,
  `CONNECTOR_POLL_MS`) that claims runs from `worker_private.connector_queue`,
  pulls the provider's contacts, companies and deals, writes them as CSV files
  in the provider's own export layout, stores each file as a source artifact
  and creates one normal import per non-empty table.

## How a sync flows

1. An admin opens Settings, Connections, and clicks Connect on a provider.
   The API stores the sha256 of a fresh random state (valid 10 minutes, bound
   to that person) and returns the provider's consent URL. The browser goes
   there.
2. The provider sends the person back to the web app's `/connect/callback`
   with `code` and `state`. The page calls `POST /v1/connectors/callback`.
   The API consumes the state (single use; unknown, reused, expired or
   foreign states all get the same 400), exchanges the code for tokens, seals
   them with `sealSecret` (purpose `connector_token`, bound to the tenant) and
   upserts the `connector_accounts` row with status `connected`.
3. Sync now calls `POST /v1/connectors/{provider}/sync`. The repository locks
   the account, refuses when it is not connected (404) or when a run is
   already QUEUED or RUNNING (409), then inserts a `connector_sync_runs` row
   and a `worker_private.connector_queue` row in one transaction. The API
   answers 202.
4. The worker claims the queue row, opens the tenant unit of work as the
   queued principal, marks the run RUNNING, opens the sealed tokens (refreshing
   them when they expire within 2 minutes) and pages through the provider's
   three tables.
5. For each non-empty table the worker builds a CSV in exactly the layout of
   the provider's own export (same header names as the f14 HubSpot and f15
   Pipedrive fixtures), stores it as a source artifact with metadata
   `connector: <provider>` and creates one import per file, the same calls
   `POST /v1/imports` plus complete-upload make. Each import is named
   `<provider>-<table>-<UTC date>.csv`.
6. The run finishes DONE with per-table row counts and import ids, and the
   account's `last_sync_*` fields are set. The ordinary import worker then
   profiles each import; detected_source marks it as hubspot or pipedrive and
   the preset mapping proposes the same mapping as the fixture files. From
   there the normal review, validate, approve and execute steps apply.

Nothing is ever written back to the provider. There are no write scopes.

## States of a run

`QUEUED` (created, waiting for the worker), `RUNNING` (claimed), `DONE`,
`FAILED`. At most one QUEUED or RUNNING run per account; the partial unique
index is the backstop. A provider 401 after a refresh attempt fails the run
with the fixed sentence "The provider rejected the saved connection.
Reconnect it." and sets the account status to `error`. A 429 or 5xx retries
the queue row after 60, 300 and 900 seconds; the fourth failure ends the run
FAILED. Error text is always a fixed plain sentence, never the provider's
response body.

## Scopes requested

- HubSpot authorize URL asks for `crm.objects.contacts.read`,
  `crm.objects.companies.read` and `crm.objects.deals.read`.
- Pipedrive's authorize URL carries no scope parameter; the app registration
  grants read access to persons, organizations and deals only.

## What is stored and what is not

Stored: one `connector_accounts` row per provider (status, display name,
scopes, sealed tokens, Pipedrive `api_base`, who connected it and when,
`last_sync_*` fields), `connector_oauth_states` rows holding only the sha256
of each state, `connector_sync_runs` rows with per-table counts and import
ids, `worker_private.connector_queue` rows with ids only, audit events for
connect, disconnect and queue, and `diagnostic_snapshots` rows with levels
only.

Not stored: plaintext access or refresh tokens anywhere (the row holds sealed
values only), authorization codes, provider response bodies, and record
values in run errors or logs. The pulled data exists only as ordinary import
artifacts and objects, with the same provenance and lineage as an uploaded
file.

## Readiness rules

`GET /v1/diagnostics/readiness` collects plain counts from SQL
(`DiagnosticsRepository.collect`) and scores them in
`apps/api/src/diagnostics/score.ts`. Percent metrics use 95/85/70/50
thresholds for levels 5/4/3/2; a zero denominator gives value null and level
null. Count metrics use the thresholds in the table. An area level is the
floor of the mean of its non-null metric levels; the overall level is the
floor of the mean of non-null area levels. Labels: 1 Needs repair, 2 Fragile,
3 Usable, 4 Solid, 5 Ready; no data gives "Not enough data yet". Each area
recommends fix_now (level 1-2), next (3), leave (4-5) or no_data.

| Area | Metric | Definition | Level rule |
|---|---|---|---|
| Data quality | contacts_with_email | contacts with a non-empty email / all contacts | percent |
| Data quality | emails_valid | emails matching the address shape / contacts with email | percent |
| Data quality | contacts_with_name | contacts with a name / all contacts | percent |
| Data quality | duplicate_emails | contacts sharing a lower-cased email / all contacts | 0 to 5, <=1 to 4, <=3 to 3, <=8 to 2, else 1 (lower is better) |
| Pipeline hygiene | deals_have_amount | open deals with amount_minor > 0 / open deals | percent |
| Pipeline hygiene | deals_have_close_date | open deals with expected_close / open deals | percent |
| Pipeline hygiene | stale_open_deals | open deals not updated for 30 days / open deals | 0 to 5, <=5 to 4, <=15 to 3, <=30 to 2, else 1 (lower is better) |
| Connections between records | contacts_with_company | contacts with a company relation / all contacts | percent |
| Connections between records | deals_with_contact | deals with a contact relation / all deals | percent |
| Freshness | records_touched_90d | contact, company and deal records updated in 90 days / all such records | >=70 to 5, >=50 to 4, >=30 to 3, >=15 to 2, else 1 |
| Ownership and access | managers | members with owner or admin role | >=2 to 5, 1 to 2 |
| Ownership and access | expired_invitations | pending invitations past expires_at | 0 to 5, <=2 to 4, else 3 |
| Ownership and access | idle_api_keys | unrevoked keys never used or idle 90 days | 0 to 5, 1 to 4, <=3 to 3, else 2 |
| AI readiness | records_ready_for_questions | contacts with name and email plus deals with title and amount / all contacts and deals | percent |
| AI readiness | plans_waiting | PROPOSED agent plans older than 3 days and not expired | 0 to 5, <=2 to 4, <=5 to 3, else 2 |

`ai_enabled` appears in the summary text only and is never scored. Archived
records are excluded everywhere. Metrics that the record list can express get
an `open_records` action linking to the filtered list; the rest get none.
Snapshots store levels and counts only, never record values.

## How to test

- `pnpm exec vitest run --config tests/integration/vitest.config.ts tests/integration/m11c.test.ts`
  runs the whole flow on real Postgres against the mock provider: connect,
  sync, runs, failure and retry paths, tenant isolation and the readiness
  report.
- `pnpm exec vitest run --config tests/security/vitest.config.ts tests/security/m11c.test.ts`
  covers RLS, hash-only oauth state, queue columns, the Pipedrive domain
  check and purge.
- `pnpm --filter @bc/migration-core test:unit` and
  `pnpm --filter @bc/api test:unit` cover the provider definitions, CSV
  layout, scoring thresholds and routes.
- `node scripts/staging-smoke.mjs` inside the api container ends with the
  guarded `m11c` step.

## Rollback

Everything is additive. Set `CONNECTOR_ENABLED=0` to stop the worker loop;
existing runs finish or can be left. Disconnect a provider from Settings to
clear its tokens. Readiness is read-only and can be ignored. Removing the
feature means reverting the routes, the worker loop and, in a later migration,
the five tables; imports already created are ordinary imports and stay.
`CONNECTOR_ALLOW_INSECURE` must stay 0 outside tests.

## Honest limits

From CONTRACTS section 6: connectors are tested against a local mock provider
and fixtures only. Real HubSpot and Pipedrive verification needs apps
registered by the owner (client ids, redirect URI) and one real account each;
until then the claim is "built and tested against a mock". Sync is one-way,
read only, on demand: no scheduled sync and no incremental cursor, so every
sync re-exports everything and relies on the duplicate-aware import. Readiness
levels are fixed rules, not a prediction.
