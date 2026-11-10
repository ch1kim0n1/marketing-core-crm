# Five-engineer execution rhythm and PR acceptance

This is the operating procedure for the first vertical slice. Actual engineer names are assigned by lead; E1–E5 are lanes, not claims about employees.

## Day 0 contract lock
Tech lead opens ADRs and records baseline choices; E1/E2/E4 approve canonical schemas, object types, import mapping and API envelope; E3 receives generated SDK/mock server; E5 freezes synthetic fixture hashes and CI commands. All future public interface changes have a versioned proposal and consumer migration notes.

## Daily loop
15-minute integration meeting: blocked contract, changed API schema, DB migration, fixture result, release gate. Engineers work parallel feature branches; merge small PRs daily; defer optional optimization. No one needs founder approval for reversible engineering decisions within agreed product scope.

## PR template
\`\`\`
Requirement: REQ-...
Ticket: BC-...
Owner + reviewers:
Purpose and out-of-scope:
Paths changed:
Contract/schema/migration changes:
Security and tenant context:
Failure and recovery behavior:
Fixture(s), command, CI result:
Telemetry and cost impact:
Screenshots/trace IDs (no PII):
Rollback/feature flag:
ADR and documentation links:
\`\`\`

## Mandatory reviewers
Shared DB schema and RLS: E1 + E5. Import IR/compiler: E2 + E1. OpenAPI/capabilities: E4 + affected consumer. UX journeys: E3 + product. Release/monitoring: E5 + security. Security can stop rollout.

## Weekly demo sequence
Week 1: local infra, typed API, mocked mapping review.
Week 2: import artifact/profile and schema proposal; review feedback.
Week 3: approved staged import, audit and reconciliation to persisted records.
Week 4: CRM record list, search, basic pipeline and pilot demo. These are *planning targets*, not commitments; slip if gates fail.
Later work prioritizes feature parity needed by actual pilot, security, reliability, then read-only assistant.

## Conflict and escalation
Architectural differences: ADR with options, tradeoffs and lead decision within one business day target. Customer promises, unexpected data rights issue, or monetization: escalate to product/executive. Cross-tenant security or unaccounted records: stop merge, open blocking issue and investigation.

## Release evidence
Link tested commit, migration version, OpenAPI spec version, fixture hashes, CI runs, security checks and rollback. A green unit test does not replace multi-tenant end-to-end verification.
