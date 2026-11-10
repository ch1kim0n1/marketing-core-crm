# Engineering handoff readiness and remaining blockers

This is a truthful checklist; docs existing does not mean code exists or tests have passed.

## Documentation review gate
[ ] Ratify ADR-001 through ADR-011 with owners and dated decisions.
[ ] Resolve auth provider, cloud region, import limits, storage retention, LLM data policy.
[ ] Validate and ratify the proposed OpenAPI JSON, review the 42 proposed endpoint-specific responses and close missing fields or examples, generate a typed SDK, add request/response fixtures, and run CI contract tests.
[ ] Run/verify numbered 0001, 0002 and 0003 migrations on PostgreSQL as nonprivileged runtime and migration roles; fix any SQL/concurrency gaps and test upgrade and RLS.
[ ] Produce sample payloads and response fixtures for every MVP endpoint.
[ ] Approve final MVP CRM feature inventory and five usability tasks.
[ ] Implement reproducible synthetic fixtures with golden expected output.
[ ] Convert BC-001–BC-034 into assigned issues with actual owners, milestones and dependencies.
[ ] Document threat model, data classification, backup retention and incident contacts.
[ ] Provision and test private AuthResolver identity; verify workspace listing, signup, invitations and membership revocation do not bypass domain RLS.
[ ] Establish measured latency, import throughput, restore and model quality baselines.
[ ] Audit all internal links, conflicting terminology, status labels and module boundaries.

## Build start criteria
Five engineers can begin parallel foundations when contracts for tenant identity, object schemas, import mapping IR and error envelopes are approved. Other decisions may remain open if they have adapter seams and explicit owners. Do not confuse 'ready to start' with 'ready to launch'.

## MVP release criteria
All G0–G2 checks pass with CI artifacts; representative unknown export yields usable CRM with explicit review and reconciliation; no P0/P1 defects; pilot UX evidence; backup restore rehearsal; security approval; documented limitations and rollback.

## Source-of-truth rule
executive/ owns company direction, business/ owns market/pricing hypotheses, engineering/ owns executable implementation. Root README is navigation only. Proposed metrics and prices are not externally validated claims.

## Evidence log (dated, local machine, not CI)
- 2026-11-10 G2 automated criteria, performance probe and local restore drill: see [tests/g2/G2-REPORT.md](../tests/g2/G2-REPORT.md), regenerate with `pnpm test:g2`.
- 2026-11-09 G1 golden import evidence: [tests/g1/G1-REPORT.md](../tests/g1/G1-REPORT.md). Owner sign-off on the recorded mismatch report is still outstanding.
- Still open for MVP release (not satisfied by the above): usability evidence from real users, production restore rehearsal, security approval, ADR ratification, ratified OpenAPI and SDK, owner decisions D-003 and data policy.
