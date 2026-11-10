# Synthetic import fixtures: machine-readable baseline

Files here contain invented example names and reserved example domains, not customer data. These files have **not** been exercised by CI yet. Use them as acceptance inputs; tests must compute SHA256 and pin parser/compiler version.

## Implemented starter fixtures
F01: single-table clean CSV, two contacts, lowercased emails. Expected JSON specifies two objects.
F02: two tables, two companies, four contacts, three company relationships and one optional unlinked contact. Expected: six imported objects, three links, no row quarantine.
F03: normalized email collision under approved \`reject\` policy. Expected: 1 imported + 1 quarantined; no automatic merge.
F04: missing company relation. Expected: contact still imported; relation intent quarantined and reported separately.

## Still required before G1
F05 encoding variants; F06 CSV formula injection; F07 ZIP bomb/oversize; F08 worker crash/restart; F09 duplicate artifact/replay; F10 multi-tenant colliding IDs; F11 nested JSON; F12 malformed currency/date; F13 malicious imported prompt instructions. These need raw files, expected disposition manifests and automated tests; absence is not a pass.

## Test contract
Run each under fresh isolated tenant, compare expected object counts and field values, source lineage, relation intents, role checks and audit. For import jobs: \`parsed_rows = imported_rows + quarantined_rows + explicitly_skipped_rows\`. Relation errors are separately accounted for and must not double-count rows. Run twice with same idempotency key; effect counts remain identical. Disagreement blocks G1.

## No unsupported claims
A fixture is not proof of migration quality until parser, compiler, worker and DB integration tests run against it. Record CI URL and fixture SHA when implemented.
