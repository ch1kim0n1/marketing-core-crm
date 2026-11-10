# Observability, quality and cost contracts

Status: proposed. Owner E5 with product and business. A metric is an instrumented definition, not a claimed result.

## Transaction observability
Traces follow \`request_id\` from browser → API → authorization → database → import/agent worker → audit/outbox. Use OpenTelemetry with span attributes limited to non-sensitive metadata. Logs structured JSON, correlated by trace ID, sampling that preserves security and error signals. Error responses include safe request ID for support.

## Domain events and metrics
\`import_created\`, \`artifact_scanned\`, \`profile_ready\`, \`mapping_edited\`, \`validation_completed\`, \`approval_granted\`, \`import_batch_committed\`, \`import_reconciled\`, \`workspace_opened\`, \`record_edited\`, \`segment_created\`, \`agent_plan_denied\`, \`agent_execution_verified\`. Correlate event to tenant pseudonym, source version and outcome; never capture raw customer fields.

## System metrics
HTTP: request count, error rate by code, p50/p95/p99 latency, tenant-level rate limits.
DB: connection saturation, lock waits, query latency, RLS denials and slow query fingerprints.
Import: queued jobs, oldest queue age, rows parsed/imported/quarantined/skipped, validation latency, batch retries, unresolved relations, unreconciled jobs.
Agent: valid plan rate, authorization denials, approval expiry, verified execution ratio, policy violations, token usage and cost per successful outcome.
UX: time to first usable workspace, abandoned wizard stage, unassisted completion of five pilot tasks, successful error recovery.
Commercial: monthly recurring revenue only when earned, conversion and retention with cohort definitions, revenue minus actual hosting/model/support costs.

## Proposed service levels (not commitments)
API availability 99.9% monthly candidate; representative indexed read p95 <500ms and write p95 <800ms candidate under defined load; no single import latency promise before file-size and queue benchmarks. Define capacity reference tests in CI/staging and record actual numbers. Alert on error-budget burn, unaccounted import rows, queue backlog, failed recovery, unauthorized tenant access and agent side-effect mismatch.

## Cost model
Per tenant cost = PostgreSQL/storage share + object storage bytes/requests + import worker compute + model tokens + API hosting + telemetry ingestion + human onboarding/support. Track **cost per successfully imported row**, **cost per activated workspace**, **cost per authorized agent execution** and **support minutes per customer**. Budget guardrails and spend caps matter before aggressive AI use.

## Dashboards
Ops dashboard: incidents, availability, latencies, worker throughput, DB capacity, failed backups.
Data integrity dashboard: import totals, unresolved errors/relationships, schema versions, duplicate prevention, audit.
Agent safety dashboard: plan attempts, permission rejections, risky approvals, side-effect verification, cost.
Product dashboard: conversion from upload to activated CRM, five-task completion, retention.
Business dashboard: pilot pipeline and willingness-to-pay results; segment actual vs assumed numbers.

## Launch evidence
Keep per-gate report with date, fixture hash, environment, tool versions, owner, measured value, failures and next action. A document saying “p95 500 ms” is not a benchmark. Publish supported performance only after controlled repeat runs.