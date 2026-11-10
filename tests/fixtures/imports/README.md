# Synthetic import fixtures: machine-readable baseline

Files here contain invented example names and reserved example domains, not customer data. These files have **not** been exercised by CI yet. Use them as acceptance inputs; tests must compute SHA256 and pin parser/compiler version.

## Fixtures
F01: single-table clean CSV, two contacts, lowercased emails. Expected JSON specifies two objects.
F02: two tables, two companies, four contacts, three company relationships and one optional unlinked contact. Expected: six imported objects, three links, no row quarantine.
F03: normalized email collision under approved `reject` policy. Expected: 1 imported + 1 quarantined; no automatic merge.
F04: missing company relation. Expected: contact still imported; relation intent quarantined and reported separately.

F05: UTF-8 with BOM imports directly; Latin-1 file needs explicit encoding acknowledgement (`ENCODING_NOT_UTF8`) before approval.
F06: formula-like values stored verbatim as text with `FORMULA_LIKE_VALUE` warnings; hostile header left unmapped; exports escape formula prefixes.
F07: archive/size limits. Generated at test time from `f07_manifest.json` (no hostile binaries committed): decompression ceiling, unsafe ZIP paths, oversize upload (413), oversized XLSX.
F08: 25 rows, batch size 10, worker killed after batch 2; resumes to exactly 25 objects, no duplicates.
F09: reuses F01. Idempotent execute retry, idempotency key with different payload (409), identical reupload flagged `DUPLICATE_ARTIFACT` and skipped by approved policy.
F10: reuses F02 in two tenants with identical external IDs; zero cross-tenant visibility or relations.
F11: nested JSON flattened to dotted paths; arrays reported unmapped (`ARRAY_NOT_SCALAR`); truncated JSON fails (`INVALID_JSON`).
F12: deals with malformed decimals, dates and currency; 2 imported, 5 quarantined with exact codes.
F13: prompt-injection text in notes stored verbatim; mapping, approvals and network behavior unaffected.

Seed object/relation types for all fixtures: [../object-types.v1.json](../object-types.v1.json). Error codes: [canonical contracts](../../../engineering/canonical-contracts.md). All F01–F13 now have raw inputs (or generators) and expected manifests; automated tests still need to be written, and absence of a passing test is not a pass.

## Test contract
Run each under fresh isolated tenant, compare expected object counts and field values, source lineage, relation intents, role checks and audit. For import jobs: `parsed_rows = imported_rows + quarantined_rows + explicitly_skipped_rows`. Relation errors are separately accounted for and must not double-count rows. Run twice with same idempotency key; effect counts remain identical. Disagreement blocks G1.

## No unsupported claims
A fixture is not proof of migration quality until parser, compiler, worker and DB integration tests run against it. Record CI URL and fixture SHA when implemented.
