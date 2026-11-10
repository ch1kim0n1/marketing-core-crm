# Engineer and coding-agent operating rules

1. Read TEAM-START-HERE.md, DECISIONS.md, engineering/README.md and engineering/canonical-contracts.md. For an affected subsystem, also read its detailed specification, tests and security sections.
2. Confirm proposed engineering defaults vs ratified ADRs. Do not silently change product strategy, public claims, data-use policy or approved interfaces.
3. Never treat documentation or stubbed contracts as shipped code. No claims of passing tests without actual CI output.
4. Build the **first migration-to-usable-marketing-CRM vertical slice**; preserve broad platform modularity but do not build phase 3–5 systems prematurely.
5. Protect tenants in **every** API, worker, agent, storage and database path. Use tenant-scoped RLS plus application policy, composite FK guards, source provenance and audited writes. No model-generated SQL or unreviewed destructive actions.
6. The model can propose schema mappings or typed plans; compiled code performs validation and effects. Keep all transformations allowlisted, versioned and reproducible.
7. Design for human usability: no essential CRM function accessible only by chat. Show mapping evidence, uncertainty, errors, retry/recovery, empty states and keyboard paths.
8. Every PR states requirement ID, exact contract changes, input/output, failure semantics, ownership/dependencies, fixtures, test results, telemetry and rollback.
9. Use synthetic fixtures. Never commit secrets or customer data. External processing and retention rules require explicit policy approval.
10. Keep executive and business docs high-level; place exhaustive implementation details in engineering/. Cross-link, don't duplicate contradictory specifications.
11. A source conflict is a blocker for the affected interface: reconcile canonical contracts and add a regression test before merging.
12. Mark release gates passed only with dated CI/measurement evidence. Never fabricate performance, migration success or competitive results.
