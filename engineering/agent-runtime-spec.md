# Governed agent runtime: build specification

Status: proposed | Owner: E4 | Phase: 2 read-only, 3 write | Dependencies: capability catalog, authz, audit, domain APIs

## Principle
LLMs interpret intent and propose typed plans; trusted code authorizes and executes them. Never run generated SQL, scripts, HTTP URLs or arbitrary tools. Treat retrieved documents, imported records and tool output as untrusted instructions.

## Capability descriptor
Each capability has stable id/version, input and output JSON Schema, permission string, side_effect classification (none/reversible/irreversible), idempotency policy, required approval level, dry-run handler and execution handler. Examples: records.search@1 (read), leads.create@1 (write/reversible), deals.move_stage@1 (write/reversible), campaigns.bulk_delete@1 (destructive/approval).

## State machine
REQUESTED → INTENT_PARSED → PLAN_VALIDATED → AUTHORIZED → PREVIEWED → AWAITING_APPROVAL (if needed) → EXECUTING → VERIFIED → COMPLETE. Terminal REJECTED, FAILED, EXPIRED, CANCELLED. Persist state transitions and correlation IDs. Any change to tenant, actor, plan hash or referenced object versions invalidates approval.

## Plan example
```json
{"version":"1","tenant_context":"server-resolved","steps":[{"capability":"leads.create@1","arguments":{"name":"Sample","source":"web"},"preconditions":[],"idempotency_key":"request-123-step-1"}],"requested_by":"principal-id"}
```
Never trust tenant_context from the model; server overwrites it. Plan validator rejects unknown fields, capability names, missing permissions, incompatible versions and steps exceeding configured limits.

## Execution protocol
1. Authenticate and load principal, tenant, role grants, resource scope.
2. Fetch only minimum authorized context; scrub secrets and sensitive values from model prompt.
3. Generate constrained structured plan; validate schema, rate and token budgets.
4. Reauthorize every step at execution time; verify optimistic object versions and policy.
5. Return dry-run diff, affected record counts and warnings.
6. Require explicit approval for bulk, external communications, deletion, irreversible operations and ambiguous targets.
7. Execute with transactional outbox/idempotency; never retry non-idempotent effects blindly.
8. Verify postconditions against authoritative DB; emit signed audit record and user-visible result with provenance.

## Failure and recovery
Partial multi-step execution returns per-step status; use compensating actions only where semantics permit. Never promise global rollback for external side effects. On timeout, query execution ledger before retry. Approval expires after 15 minutes by default (configurable policy). Logs redact PII and never include raw secrets.

## Evaluation suite
Unauthorized cross-tenant instruction; prompt injection embedded in contact notes; ambiguous target; stale approval; revoked role mid-run; duplicated request; partial external failure; hallucinated capability; huge action batch; malicious tool result. Measure final-state correctness, policy rejection rate, approval correctness, p95 latency and cost per successful action. Release gate: zero unauthorized state changes in adversarial suite and all destructive actions approval-gated.
