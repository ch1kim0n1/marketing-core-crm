# Contracts package (proposed starter)

- `openapi.json`: initial OpenAPI 3.1 contract; no claim endpoints are implemented. Wire API types and generated TS SDK to this source.
- `schemas/mapping-ir.v1.schema.json`: deterministic migration mapping IR. Never execute arbitrary strings or unsupported transforms.
- `schemas/agent-plan.v1.schema.json`: typed internal governed agent execution plan; tenant/principal identities must be filled and reauthorized server-side.
- The OpenAPI starter includes 42 operations including workspace creation/invites, exports, data platform, imports, CRM, agents; not evidence handlers exist.

Every interface change needs schema review, regenerated SDK, backward-compatibility validation and contract tests. Request body uses `schema_json`, provenance `source_ref`, relation endpoints `source_id/target_id`, workspace header `X-Workspace-ID` with server-verified membership. 

Run proposed validation during repo bootstrap: `pnpm exec @redocly/cli lint packages/contracts/openapi.json` (install/pin package first); validate JSON Schema with a 2020-12 validator and test golden examples. This README is NOT proof these commands currently work.
