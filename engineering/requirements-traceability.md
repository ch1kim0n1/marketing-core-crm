# Requirements traceability matrix

Status: proposed. Each requirement must map to code, tests and gate. Add rows when scope expands.

| ID | User outcome | Owning docs | Initial ticket | Evidence | Gate |
|---|---|---|---|---|---|
| REQ-001 | Sign in and select isolated workspace | database-ddl-and-migrations, api-contracts-v1 | BC-002 | tenant RLS/IDOR suite | G0 |
| REQ-002 | Define and version business object schema | data-platform-spec | BC-005 | schema compatibility tests | G1 |
| REQ-003 | Upload supported export safely | migration-engine-spec | BC-010 | F01,F05,F07 | G1 |
| REQ-004 | See inferred tables and relationships | migration-engine-spec, frontend-ux-implementation | BC-011,013 | F02 + UI screenshot/test | G1 |
| REQ-005 | Approve deterministic mapping before writes | migration-engine-spec | BC-012,015 | changed mapping invalidates approval | G1 |
| REQ-006 | Import without silent data loss | migration-engine-spec | BC-014,016 | row reconciliation F01–F12 | G1 |
| REQ-007 | Use generated contacts/companies workspace | crm-product-spec | BC-017 | Playwright import-to-contact | G1 |
| REQ-008 | Manage marketing pipeline and campaigns | crm-product-spec | BC-020,021 | E2E CRM journeys | G2 |
| REQ-009 | Query data with grounded read-only AI | agent-runtime-spec | BC-022 | authorized source citations | G2 |
| REQ-010 | Execute typed approved agent actions | agent-runtime-spec | future ticket | adversarial agent eval | G3 |
| REQ-011 | Explore business ontology and lineage | ontology-intelligence-spec | future ticket | graph traversal/lineage suite | G3 |
| REQ-012 | Forecast with uncertainty and backtests | ontology-intelligence-spec | future ticket | time-split model card | G4 |
| REQ-013 | Export tenant-owned data | crm-product-spec | future ticket | round-trip and permissions | G2 |
| REQ-014 | Recover interrupted import and DB failures | deployment-runbook | BC-014,034 | restart/replay and restore drill | G1/G2 |
| REQ-015 | Trace any privileged action | quality-and-security | BC-016,033 | audit correlation end-to-end | G1 |

## Change control
New requirement: owner assigns stable ID, product priority, dependencies, exact contract, acceptance evidence and release gate. Changes to accepted behavior update all linked documents and fixture expectations in same PR. Traceability is not a substitute for execution evidence.
