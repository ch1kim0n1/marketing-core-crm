# Adaptive migration engine: implementation specification

**Status:** Proposed. **Owner:** E2. **Phase:** 1.

## First supported sources

CSV files, ZIP bundles of CSV files, JSON arrays and XLSX worksheets. Unsupported files fail with explicit reasons; vendor API sync is post-MVP. Apply file size/row limits configured per plan; stream parsing rather than buffering whole uploads.

## State machine

Operational state transitions, revision preconditions and recovery semantics are defined in [import-determinism-and-recovery.md](import-determinism-and-recovery.md) and in the SQL `import_jobs.state` constraints. High-level journey: CREATED → UPLOADED → PROFILED → REVIEW_REQUIRED → VALIDATED → APPROVED → IMPORTING → RECONCILING → COMPLETE. FAILED, CANCELLED and NEEDS_REVIEW are explicit failure states. No domain writes before approved immutable mapping and validation; retries are idempotent.

## Pipeline

1. Receive file to quarantine object storage, record SHA-256, uploader, tenant, original name and size.
2. Validate extension and actual content, zip-bomb bounds, CSV formula risks, MIME/encoding, malware scan policy and per-tenant quotas.
3. Profile columns: inferred primitive types, null ratios, uniqueness, candidate keys, value distributions and sampled examples (redacted in model context).
4. Infer entities and relations from names, data statistics and candidate joins; retain multiple hypotheses with confidence and supporting evidence.
5. Propose a versioned mapping IR. AI may suggest but must not directly execute transformations.
6. Show preview: source→target fields, relationships, coercions, rejected rows, duplicate strategy and expected counts. Require human approval for ambiguous or destructive mappings.
7. Compile IR to an allowlisted deterministic transform DAG; validate schema, cycles, references, transform semantics and permissions.
8. Execute staging import in bounded batches; preserve source row identifiers and lineage; checkpoint after each committed batch.
9. Reconcile row counts, field coverage, relation resolution, rejected rows and checksum-based source lineage. Produce downloadable discrepancy report.
10. Promote validated objects and publish workspace; support compensating rollback by import batch where safe.

The validation schema is [mapping-ir.v1.schema.json](../packages/contracts/schemas/mapping-ir.v1.schema.json). Structured relationship lookups are required to reconstruct companies and contacts from separate source tables; the compiler may not invent unresolved joins.

## Mapping IR example

```json
{"version":"1","source":{"artifact_id":"00000000-0000-4000-8000-000000000001","table":"contacts.csv"},"target_type":"contact","target_type_version":1,"key":["email"],"fields":[{"source":"Email","target":"email","transform":"trim_lower"},{"source":"Full Name","target":"name","transform":"trim"}],"relationships":[{"source_field":"CompanyID","target_type":"company","lookup_field":"external_id","relation_type":"contact_company","on_missing":"quarantine"}],"on_duplicate":"review","unmatched_relation":"quarantine"}
```

Compiler rejects arbitrary code, SQL, network calls, unknown transforms, unbounded regex, cycles and missing required fields. Each compiled plan stores source checksum, mapping hash, schema version, compiler version and approval identity.

## Failure policy

Never silently drop rows or fields. Invalid rows go to quarantine with row number, error code and remediation. Unresolved relations remain visible and unlinked until approved. No automatic merge on weak identifiers. Duplicate detection is advisory unless exact key policy approved.

## Exit gate

Golden fixtures cover mixed encodings, duplicate keys, missing FKs, reordered columns, malformed JSON, hostile spreadsheets, repeated uploads, interrupted jobs and tenant-crossing references. Imported + quarantined + explicitly skipped must equal parsed records. A rerun with identical idempotency key creates no duplicate objects. User can inspect every rejected row.
