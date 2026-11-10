# G1 gate report

- Date (UTC): 2026-11-10T07:47:25.566Z
- Git SHA: a82f50960dd0f1523906cced46e2f1f3f4325bc0
- Node: v25.2.0
- Parser version: 1.0.0
- Compiler version: mapping-compiler/1
- Version source: exported constants from @bc/migration-core
- Vitest suites: 16, assertions: 33, failed: 0

## Package versions

| package | version |
| --- | --- |
| @bc/migration-core | 0.0.0 |
| @bc/import-worker | 0.0.0 |
| @bc/api | 0.0.0 |
| @bc/db | 0.0.0 |
| vitest | 5.0.5 |

## Fixtures F01 to F13

| fixture | sha256 (fixture files) | recorded tests passed | failed | verdict |
| --- | --- | --- | --- | --- |
| F01 | 322221f886844e5602c6a436b717191a0cf2ab8b8745fac7d68a0025fc68051b | 4 | 0 | PASS |
| F02 | 9ec81154481196f0489ffb3f1acddeca6708fdaeaa2e15ab078c775ced579bb4 | 4 | 0 | PASS |
| F03 | 689b5cf39422e2dd581cfc42a2d27b7c34d40b08d674029687c137e59d94a6a7 | 1 | 0 | PASS |
| F04 | a3f4b36596d0a6946f4818f68cf2f0976560111ffb3fb48ce64a43116ee0b009 | 2 | 0 | PASS |
| F05 | 20da2bc7c68b9b15298c34d26e7fa4c42e7a698f5ad8e00772e151bc2270228b | 2 | 0 | PASS |
| F06 | b606b0d2de2f0f85f2c783d979a4d25d90f3a56b160b0d2bb14fa5cf85173449 | 1 | 0 | PASS |
| F07 | 819a8f5029aeb9fa81d7f6e7d1156999fc1f8a2ff47a0f1c183ee006c8fda42e | 4 | 0 | PASS |
| F08 | c2a73d8cb00d64ee7b7b798017ee235c73f644017165830452c4d3cd1e2ca750 | 4 | 0 | PASS |
| F09 | 9a06645cb8009de95acb1a4d07258ba63dd5a84445ac386441465c3cc41c64df | 3 | 0 | PASS |
| F10 | 898b4720cf64699905f839ad704a006f53a0e84b4daf651da7ea55aac8636007 | 3 | 0 | PASS |
| F11 | 4deb57195a0f6301aba1edae6fb45d47b374c7fe786e768fdb307812cad9f56d | 2 | 0 | PASS |
| F12 | 4d2108f40290242b73a619ec194fcd0b06684b20738e56701fe2810fd7c47207 | 1 | 0 | PASS |
| F13 | db04e9e0202202a20008728c1aae39d26098640d1fe75291c1e0f271b385289f | 1 | 0 | PASS |

## Stress run

- Verdict: PASS
- Rows: 100000
- Seconds: 121.292
- Peak RSS delta MB: 257.3
- Import id: d8d1afdc-6bb1-4577-8f07-721f667346f4

## Restart and replay

| test | status |
| --- | --- |
| restart-replay.test.ts: F01 profile and validate tasks enqueued twice give identical hashes | passed |
| restart-replay.test.ts: F01 execute retried with the same idempotency key returns the stored response | passed |
| restart-replay.test.ts: F08 execute task replayed twice after a mid-execute crash ends at 25 objects | passed |
| import-worker.test.ts: F01 end to end: COMPLETE with 2 contacts and lineage | passed |
| import-worker.test.ts: F08 resume: crash after batch 2 reaches exactly 25 objects | passed |
| import-worker.test.ts: F04: contact imports, orphan relation intent quarantined | passed |

## Two-tenant isolation (F10)

Recorded imports: 4
- 49779f95-bf48-4c2a-a715-1c67884743aa: state COMPLETE, parsed 2, imported 2, quarantined 0, skipped 0, relations 0, unresolved 0
- 5fdb20c8-b926-48f2-bf83-73fa8a43caf3: state COMPLETE, parsed 4, imported 4, quarantined 0, skipped 0, relations 3, unresolved 0
- 959cdd1d-bed1-4d14-8338-d8b2d88e45a9: state COMPLETE, parsed 2, imported 2, quarantined 0, skipped 0, relations 0, unresolved 0
- e82c485c-31dd-4263-8631-b760b9b2622e: state COMPLETE, parsed 4, imported 4, quarantined 0, skipped 0, relations 3, unresolved 0

## Reconciliation mismatches

No mismatches. Every recorded import satisfies parsed = imported + quarantined + skipped.

silent loss rows: 0

## Verdict: PASS
