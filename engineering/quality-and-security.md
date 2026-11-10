# Quality, security and benchmark contract

**Status: proposed release policy.**

## Required test layers
Unit: mapping transforms, validation, authorization, business rules. Integration: transactional imports, queue retries, policy checks and graph relations. E2E: import to usable workspace and critical marketing journeys. Property-based/fuzz: malformed files, encoding, duplicate IDs, nulls, collisions and adversarial schema values. Load: concurrent imports, query p95/p99, queue backpressure. Security: tenant boundary, object-level authorization, prompt injection, SSRF, file handling, secret exposure. Recovery: process crash, partial failure, restore and replay.

## Benchmark datasets
Maintain synthetic golden fixtures: clean export, inconsistent multi-file export, missing foreign keys, duplicates, conflicting fields, malformed encodings, huge files and intentionally malicious records. Keep provenance and expected outputs. Never commit production customer data.

## Candidate targets — not measured claims
- Zero silent data loss on supported imports.
- 100% authorization enforcement on all privileged API operations.
- 99.9%+ field/record preservation on validated supported fixtures, with explicit exclusions.
- Standard supported workspace usable within 10 minutes, measured end-to-end.
- 95%+ unaided success across five representative marketing tasks in pilot usability tests.

## Security gates
Encryption in transit and at rest, secrets outside repository, tenant isolation, least privilege, immutable audit trails, retention/deletion controls, consent and provenance for data reuse. Critical cross-tenant or privilege-escalation defect blocks release regardless of other metrics.

## Agent evaluation
Measure intent parsing, policy compliance, correct execution, unauthorized-action rejection, hallucinated capability rejection, latency, tokens, failure recovery and approval correctness. Separate planner success from final state correctness.

## Competitive evaluation
Use same sanitized dataset, tasks, user profile, time budget and assistance rules for Business Core, Twenty, Relaticle and other available comparators. Publish raw methodology and version/date; no unsupported winner claim.
