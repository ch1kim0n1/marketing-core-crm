# Import execution protocol — algorithms, failure states and recovery

Owner E2, DB E1, ops E5, UX E3. This specification supplements migration-engine-spec.md and is the authoritative detailed job protocol.

## Job states and allowed transitions
\`CREATED → UPLOADING → UPLOADED → SCANNING → PROFILED → MAPPING_PROPOSED → REVIEW_REQUIRED → VALIDATING → VALIDATED → AWAITING_APPROVAL → APPROVED → IMPORTING → RECONCILING → COMPLETE\`.
\`FAILED\`, \`CANCEL_REQUESTED\`, \`CANCELLED\`, and \`NEEDS_REVIEW\` are additional states with explicit operator/user recovery. Previous abbreviated state sequence in migration-engine-spec.md is conceptual; this expanded sequence is operational.

Transition function must enforce (from-state,to-state), actor type, permission, expected job revision and immutable audit event inside one transaction. Unauthorized or nonadjacent transition returns 409 INVALID_IMPORT_STATE. No writes to production domain objects until APPROVED. A validation warning may still require explicit acknowledgement; fatal errors prohibit approval.

## Artifact identity and safety
Artifact storage key \`tenant/<tenant-id>/imports/<artifact-id>/raw\`, independent of user filename. Validate server-calculated SHA256, content size, decompression ceiling, row count cap, recursion cap, encoding and content types. Reject files exceeding configured limits before heavy parsing. ZIP traversal path components (\`../\`, absolute paths, symlinks) rejected. Formula cells in XLSX imported as evaluated cached values only when safe and expected; never execute macros/formulas.

## Profiling algorithm
For every source table: stream records, count total, types by parse-rate, null rate, distinct estimates, possible primary keys (uniqueness/non-null), candidate relation columns (name similarity, value overlap), anomaly count and schema fingerprint. Source sample is capped and scrubbed of sensitive fields before AI. Model output must be structured hypotheses with evidence and confidence; absence of high-confidence inference means manual mapping.

## Mapping compiler invariants
Input IR maps specific source table and columns to published target object type version. Allowlisted operations \`identity\`, \`trim\`, \`trim_lower\`, \`parse_iso_date\`, \`parse_decimal_minor_units\`, \`map_enum\`, \`concat\`, \`constant\` (bounded literals); each has explicit coercion/error semantics. Reject executable source, arbitrary regex and external network calls. Bind IR hash and compiler version; canonical JSON serialization required before SHA256. Save immutable compiled manifest.

## Validation and preview
Build deterministic preview against the artifact and target schema revision, with counts by table: parsed, valid, rejected, duplicate, unresolved-reference, policy violation and inferred field coverage. Show at least first 20 representative errors plus totals and downloadable full error manifest. Identity strategy chosen explicitly: exact business key with user approval or source-row-generated ID; never fuzzy auto-merge.

## Execution algorithm
1. Lock job and immutable manifest by \`import_id\`.
2. Stream source to \`staging_rows\` with \`source_row_key = sha256(artifact_sha256 + table_key + row_number)\` and a uniqueness constraint scoped to tenant/import. Row numbering must be stable for source parsing version.
3. Validate rows individually and record disposition; only accepted rows proceed.
4. Resolve approved business keys to stable object IDs in staging; build relation intents with exact source references.
5. For bounded batches, open tenant-local DB transaction; upsert accepted objects on unique import/source identity, write lineage and audit/outbox, mark batch committed. Job checkpoint after commit.
6. Resolve relations after object IDs exist, with explicit quarantine policy for missing references.
7. Reconcile: every parsed source row has exactly one disposition; compare row counts, field coverage, relation resolution and artifact hash. If mismatch, fail CLOSED and mark \`NEEDS_REVIEW\`.
8. Publish workspace links only after reconciliation; expose summary and rejected rows.

**Exact-once effect from at-least-once delivery:** job execution may retry; unique keys and idempotent transaction results make observable records non-duplicated. Do not pretend queue delivery itself is exactly-once.

## Failure matrix
- Crash precommit: batch transaction rolls back; retry batch.
- Crash postcommit/preack: lookup committed batch/source-row keys, do not duplicate.
- Stale mapping after approval: reject execute; request fresh validation/approval.
- Missing foreign key: quarantine unresolved relation; do not silently invent.
- User cancellation: stop before next batch, preserve committed rows and status; offer safe import-batch cleanup only with permission and conflict detection.
- Source artifact expired: fail with recovery path; never re-create unknown bytes.
- Downstream indexing failure: preserve canonical DB write, rebuild derived index from outbox.
- Tenant/role revoked midrun: stop at checkpoint and reauthorize; no stale approval continuation.

## API and UX recovery
GET job always returns server-persisted stage, counts and revision; user refresh restores view. Mutating requests require expected job revision/idempotency key. Provide next actionable step: edit mapping, retry recoverable stage, export rejection report, or contact support with request ID.

## Evidence required to exit G1
Golden fixtures F01–F13 with manifest hashes, parser/compiler version and expected counts; replay and restart simulation; two-tenant isolation; 100k-row stress fixture; signed review of mismatch report and no silent data loss.