# Semantic catalog and schema compiler — implementation contract

Status: proposed design. Owner E1 (catalog/type registry), E2 (inference/compiler), E4 (AI adapter). Phase 1 initial, phases 3–4 extended.

## Purpose and non-goals
A customer export may contain Contacts, Clients, "Account Name", "CustomerID" and ad hoc metadata with unknown relationships. Our core value is reconstructing a **reviewable, semantically meaningful and versioned** object/relationship model, not dropping raw data into a generic table or letting a language model invent database writes.

Do not ship an unreviewed schema or assume different companies share identical domain semantics. Do not map a business key onto an existing record based solely on similar spelling.

## Inputs
\`ArtifactProfile\`: artifact SHA256; list of source tables with row count, column names, inferred primitive types, null/unique ratios, sampled distributions, possible keys and example value ranges; candidate joins with overlap metrics. Profile is tenant scoped and linked to parser version.
\`TenantCatalog\`: existing published \`object_types\`, \`relation_types\`, field semantics, PII labels and schema versions. Empty catalog is valid.
\`ProductTemplate\`: optional marketing CRM vocabulary (contact, company, lead, deal, campaign, activity); templates are suggestions, **not** hardwired into core database logic.
\`UserOverrides\`: confirmed field types, object names, relationships, duplicate handling and privacy labels.

## Output: immutable SchemaProposal
\`\`\`json
{
  "proposal_version": "1",
  "artifact_sha256": "64-character-hex",
  "tenant_catalog_revision": 0,
  "entities": [
    {
      "source_table": "contacts.csv",
      "proposed_key": "contact",
      "published_type_version": null,
      "fields": [
        {"source": "Email", "target": "email", "primitive": "string",
         "semantic_type": "contact.email", "required": false,
         "confidence": 0.96, "evidence": ["header-similarity","value-pattern"],
         "privacy_label": "confidential"}
      ],
      "candidate_key": ["Email"]
    }
  ],
  "relationships": [
    {"source_table": "contacts.csv", "source_column": "CompanyID",
     "target_table": "companies.csv", "target_column": "company_id",
     "semantic_relation": "contact_company", "confidence": 0.91,
     "evidence": ["value-overlap","header-candidate"]}
  ],
  "warnings": []
}
\`\`\`
Confidence is an internal ranking, not an asserted probability without calibration. Each inference must have inspectable evidence. Low certainty always remains an editable suggestion.

## Algorithm, step by step
1. **Parse and fingerprint:** stream source safely, normalize Unicode headers (preserve originals in provenance), detect likely encoding/types. Fingerprint structural column names/types/distributions, not full PII.
2. **Column classification:** evaluate parse rates for text, date, currency, ID, phone, email, enum and boolean. A phone-like number is never stored as integer. Respect leading zeros.
3. **Entity candidates:** propose table-to-object type and column-to-field assignments using rule-based names and approved model adapter. Produce ranked hypotheses; do not silently choose if collisions exist.
4. **Key inference:** score non-null uniqueness and stability; weak key -> require manual selection or stable row-specific ID. Never auto-merge by fuzzy names.
5. **Join inference:** compare candidate FK distributions against candidate target keys with sample coverage; distinguish missing references from optional relationships; provide overlap evidence and unresolved counts.
6. **Semantic merge:** compare against existing tenant catalog and marketing template. If a published type already exists, choose explicit append-compatible mapping or propose new version; no mutation of published schemas.
7. **Privacy classification:** label field sensitivity; block raw restricted data from model prompts by default. Detect likely secrets and high-risk identifiers.
8. **User review:** show object/type diagram, proposed keys, fields, relationships, confidence, examples, conflicts and change impact; require explicit approval for ambiguous/irreversible choices.
9. **Compiler:** validate mapping JSON against \`mapping-ir.v1.schema.json\`, resolve semantic keys to exact published type versions and relation definitions, generate allowlisted pure transformation DAG, hash canonicalized plan and bind it to source and schema versions.
10. **Validation:** materialize preview/staging rows, detect type failures, key conflicts and orphan joins; return exact disposition report before approval.
11. **Publish and execute:** after approved plan and tenant check, commit schema versions and records with lineage in controlled batches. Reconcile row and relation counts; never publish incomplete success.

## Type compatibility
Allowed widening (requires recorded schema migration): enum additions, optional fields, narrow integer→safe decimal according to policy, newly optional relations. Breaking: field removal, changing key semantics, incompatible type narrowing, making optional required without backfill. Breaking changes require versioned type and migration/backfill plan with dry-run error count.

## Ownership of key artifacts
\`packages/semantic\`: \`Catalog\`, \`SchemaProposal\`, \`TypeResolver\`, \`RelationResolver\`; immutable type registry reads.
\`packages/migration-core\`: \`SourceProfiler\`, \`InferenceAdapter\`, \`MappingCompiler\`, \`ValidationRunner\`, \`CompiledPlan\`.
\`packages/contracts/schemas\`: validated JSON schemas.
\`workers/import-worker\`: deterministic execution and reconciliation.
\`apps/web/features/imports\`: evidence-backed review and manual override.
The AI adapter returns suggestions only. Compiler has no LLM dependency.

## Cases requiring explicit UI intervention
Duplicate human-readable names with distinct IDs; imported company string not found in company table; malformed dates/currencies; mixed ID representations; multiple equally plausible join keys; conflicting target type; source columns absent on retry; field data labeled restricted; related tables imported in different order; extra source fields with no mapped target.

## API/UI dependencies
\`GET /v1/imports/{id}/profile\` supplies source evidence; a schema-proposal response must include candidates and uncertainty; \`POST /v1/imports/{id}/mapping\` stores reviewed mapping IR; \`POST .../validate\` produces source-hash and schema-bound preview. Before contract freeze, extend OpenAPI with explicit SchemaProposal schema and response fields.

## Test suite
Clean two-file join; orphan FK; 1-to-many and many-to-many; cyclic relation; Unicode headers; "00123" key preservation; schema version conflict; reversible field rename; malicious model suggestion; model offline fallback; source reorder; two tenants with same vendor IDs. Gate: all accounted source rows and explicit mapping/relationship provenance; no auto-merge on weak evidence.