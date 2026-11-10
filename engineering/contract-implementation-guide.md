# Contract implementation guide: API, DB, import and tests

Status: proposed implementation starter. Owners E1/E2/E4/E5. Contract artifacts **exist**, but no service implementation, migration execution, generated SDK or CI proof is implied.

## Current machine-readable files
- [openapi.json](../packages/contracts/openapi.json) — OpenAPI 3.1 definition of typed MVP routes, workspace header, request bodies and error envelope. The initial 42 operations now use typed starter response envelopes. Validate their exact fields, sample payloads, access policies, statuses and compatibility in CI before contract freeze.
- [mapping-ir.v1.schema.json](../packages/contracts/schemas/mapping-ir.v1.schema.json) — deterministic compiler input with explicit relationship lookup definitions.
- [agent-plan.v1.schema.json](../packages/contracts/schemas/agent-plan.v1.schema.json) — typed governed agent plan; tenant/principal identities filled and reauthorized server-side.
- [0001_initial.sql](../packages/db/migrations/0001_initial.sql) — core tenant/domain/import/audit/agent tables and tenant RLS.
- [0002_integrity_and_approvals.sql](../packages/db/migrations/0002_integrity_and_approvals.sql) — immutable plans/approvals/lineage/idempotency and relationship cardinality enforcement.
- [0003_workspace_directory.sql](../packages/db/migrations/0003_workspace_directory.sql) — private identity-to-workspace directory, membership sync trigger and invitations.

## Engineering sequence
E1 runs the SQL migrations on fresh PostgreSQL 16+ with non-privileged runtime DB role; proves RLS, FK, schema immutability, relation cardinality and audit append-only with integration tests. E4 validates OpenAPI schema with a 3.1-aware linter and generates a strict TypeScript client; rejects untyped endpoints. E2 validates mapping IR with JSON Schema draft 2020-12, then writes pure compiler with golden fixtures. E3 builds UI against generated SDK and mock server; E5 runs cross-module CI.

## Contract freeze checklist
1. Source naming exactly matches canonical-contracts.md: `subject`, `schema_json`, `source_ref`, `source_id`, `target_id`.
2. All resource APIs check OIDC identity plus verified `X-Workspace-ID` membership and access policy; tenant_id never comes from model/client body.
3. Every write has documented idempotency, expected version, authorization, status codes and eventual job result.
4. Schema changes and import mapping changes invalidate prior approval.
5. Every endpoint has explicit response type, example request, example response and cross-tenant error case.
6. SQL migrates from blank DB; permissions and RLS tests run as runtime DB role (not owner/superuser).
7. Synthetic end-to-end fixture maps company/contact relation and reconciles every row.
8. Generation and validation commands are pinned and work in CI, with evidence linked to task.

## Contract/test ownership
API contracts E4; DB migrations E1; mapping compiler E2; UX consumer E3; CI/release evidence E5. Cross-boundary changes require E1/E2/E4 review, not solo modification. Any field or state conflict must be resolved in the source contract and reproduced as a test.
