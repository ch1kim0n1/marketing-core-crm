# Integrations, export and portability

Status: MVP import, export and M10 trust features built; direct CRM adapters remain proposed. Owner E4; migration owned E2.

M10 (contract v12) added the trust and integration surface described in
[m10-trust-and-integrations.md](m10-trust-and-integrations.md): record history
and import lineage, the object graph, custom fields, customer API keys,
signed outgoing webhooks with retries, HubSpot and Pipedrive import presets,
workspace data export through /v1/exports, and a per-workspace model key.
The webhook dispatcher polls its queue inside the import worker process; there
is still no inbound connector framework.

## MVP import promise
Accept customer-provided CSV, JSON, XLSX and ZIP exports with explicit constraints. Never promise direct connectivity to every CRM, perfect schema reconstruction or lossless vendor metadata. Keep raw artifact checksum, field-level lineage, mapping revision and rejected-row report.

## API and SDK
Publish OpenAPI 3.1 and generated TypeScript SDK first. Version endpoints and semantic schema independently. Use opaque pagination cursors, idempotency keys, rate-limit headers and structured error codes. Webhooks are post-MVP and must use HMAC signatures, retries, ordering guidance and dedupe IDs.

## CRM exports
User-initiated export of authorized objects, relationships, schema definitions and attachments manifest. Produce manifest.json with schema versions, record counts, UTC timestamp, checksums and stable source references. Provide CSV for simple tables and JSONL/JSON for relations and nested fields. Re-import into clean tenant in CI to verify semantic round-trip; document fields not representable in CSV.

## Future adapters
Home services: Housecall Pro, Jobber and ServiceTitan are research targets, not confirmed integrations. Marketing: HubSpot, HighLevel, Salesforce, Zoho and Attio are targets subject to API access, vendor terms and customer permissions. Build adapters behind SourceAdapter {detect, listEntities, streamRecords, checkpoint, rateLimitPolicy}; never embed vendor assumptions in mapping compiler.

## Sync later
Incremental sync needs cursor/watermark, conflict policy, deletion tombstones, rate-limit/backoff, schema drift detection, audit and consent. No two-way sync before explicit conflict semantics and data ownership boundaries.

## Security and tests
Per-tenant credentials encrypted in secrets manager, least-privilege OAuth scopes, revocation, no credentials in logs. Tests: expired token, API quota, partial page, duplicated webhook, schema drift, deleted source record, export/import round-trip and tenant isolation.
