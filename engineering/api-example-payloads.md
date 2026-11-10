# API examples and end-to-end contract walk-through

Status: illustrative **proposed** payloads. Canonical machine schema is packages/contracts/openapi.json. UUIDs here are synthetic. Do not treat examples as running endpoints.

## Authentication and tenant routing
All tenant resource requests require \`Authorization: Bearer <OIDC token>\`, \`X-Workspace-ID: 11111111-1111-4111-8111-111111111111\`, plus \`Idempotency-Key\` on writes. Server verifies identity is an active member before setting DB tenant context; never trust workspace selection by itself. Workspace discovery/creation and invitation acceptance are exceptions that run through the authenticated bootstrap scope.

## 1. Create workspace
\`POST /v1/workspaces\`
\`\`\`json
{"slug":"sample-agency"}
\`\`\`
Response \`data: {id,slug,status,created_at}\`, \`meta.request_id\`. This operation creates owner principal/role/membership in one auditable transaction.

## 2. Upload an artifact
\`POST /v1/imports\`
\`\`\`json
{"filename":"contacts.csv","size_bytes":1024,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
\`\`\`
Response \`data: {import_id,upload_url,expires_at}\`. Upload URL scoped to this object and short lifetime. After upload, \`POST /v1/imports/{id}/complete-upload\` with verified SHA256. On mismatch, quarantine and fail; never parse.

## 3. Inspect profile and schema candidates
\`GET /v1/imports/{id}/profile\`: table keys, count, inferred types, null/unique ratios, key candidates, relation candidates, warnings. UI must show supporting evidence and uncertain alternatives. A company/contact relationship inferred from \`CompanyID\` must still be reviewed before import.

## 4. Save reviewed deterministic mapping
\`POST /v1/imports/{id}/mapping\`
\`\`\`json
{
  "expected_revision": 0,
  "mapping_ir": {
    "version":"1",
    "source":{"artifact_id":"22222222-2222-4222-8222-222222222222","table":"contacts.csv"},
    "target_type":"contact",
    "target_type_version":1,
    "key":["email"],
    "fields":[
      {"source":"Full Name","target":"name","transform":"trim"},
      {"source":"Email","target":"email","transform":"trim_lower"}
    ],
    "relationships":[
      {"source_field":"CompanyID","target_type":"company","lookup_field":"external_id",
       "relation_type":"contact_company","on_missing":"quarantine"}
    ],
    "on_duplicate":"review",
    "unmatched_relation":"quarantine"
  }
}
\`\`\`
Required JSON Schema is packages/contracts/schemas/mapping-ir.v1.schema.json. Validate that target type version and referenced relations are published/compatible. The example requires importing \`companies.csv\` with company.external_id first or in same staged plan.

## 5. Validate, approve and execute
\`POST /v1/imports/{id}/validate\` body \`{"expected_revision":1}\`. Wait for \`GET /v1/imports/{id}/validation\`: warnings, row dispositions, unresolved relations and validation hash. User explicitly approves via \`POST /v1/imports/{id}/approve\` body \`{"mapping_hash":"...","validation_hash":"..."}\`. Approval returns short-lived token bound to tenant, actor, artifact and schema versions. \`POST /v1/imports/{id}/execute\` body \`{"approval_token":"..."}\`, with idempotency key; returns job state, not final success.

## 6. Reconciliation
\`GET /v1/imports/{id}/reconciliation\`
\`\`\`json
{"data":{"import_id":"33333333-3333-4333-8333-333333333333",
 "parsed":6,"imported":6,"quarantined":0,"explicitly_skipped":0,
 "relations_created":3,"unresolved_relations":0,"complete":true},
 "meta":{"request_id":"req-synthetic"}}
\`\`\`
The values correspond to synthetic F02 expected fixture, not a real test run.

## 7. Operate CRM
\`POST /v1/objects\` body \`{"type_id":"44444444-4444-4444-8444-444444444444","data":{"name":"Alice Chen","email":"alice@acme.example"}}\`. Patch requires expected version; wrong version returns 409. CRM views/segments use versioned filter AST, not SQL; read-only agent uses scoped capability references.

## 8. Error example
\`\`\`json
{"error":{"code":"VERSION_CONFLICT","message":"Record changed since it was loaded",
 "details":[{"path":"expected_version","reason":"stale"}],
 "request_id":"req-synthetic"}}
\`\`\`
No stack trace, raw SQL or other tenant's record content may be returned.

## Contract tests every step
Unauthenticated, wrong workspace, field-scope denial, concurrent mapping change, repeated idempotency key, expired approval, rejected row, worker crash/restart, browser refresh and export re-import. Add explicit examples to OpenAPI and generated mock server before G1.