# Agent capability execution, observability and recovery — detailed design

Status: proposed. Owner E4; E1 policy, E5 telemetry. Phase 2 grounded read; Phase 3 governed write.

## Why a separate runtime?
An LLM must not become a privileged operator with free SQL, HTTP, shell or undocumented tools. Business Core exposes typed, discoverable capabilities and executes only actions permitted by the same rules as the human UI. Agent correctness is judged by resulting database state and evidence, not plausibility of textual output.

## Capability registry
\`\`\`json
{
 "id":"deals.move_stage", "version":1,
 "permission":"object:update", "resource_type":"deal",
 "risk":"reversible_write", "approval":"preview_and_confirm",
 "idempotency":"required",
 "inputs":{"deal_id":"uuid","expected_version":"positive_integer","to_stage":"enum"},
 "outputs":{"deal_id":"uuid","version":"positive_integer","stage":"enum"}
}
\`\`\`
Implement descriptor as versioned JSON Schema contract with handler pair \`preview()\` / \`execute()\`, authorization middleware and side-effect declaration. Registry publishes only capabilities permitted to actor; no arbitrary plugin injection at request time.

## Planner → executor separation
1. Authenticate user, verify workspace, permissions and data access scope.
2. Retrieve minimal authorized context and object/version identifiers.
3. Let LLM propose a typed plan with bounded steps; validate plan schema and capability versions.
4. Resolve every target deterministically; ambiguous record names are not execution IDs.
5. Reauthorize each step before preview, calculate expected record diffs, affected counts and side effects.
6. Hash canonical plan including tenant, principal, resource versions, step arguments and expiry; persist state.
7. For writes, present preview. Require user's explicit approval for dangerous, external, bulk and irreversible effects.
8. On execute, verify approval actor/tenant/hash, expiry and current roles/versions; run trusted handler in tenant-local transaction/outbox. Never pass model free-form SQL to DB.
9. Verify postcondition; append audit and trace, link to source record and request IDs.
10. Return precise succeeded/failed/unknown status; no fictional "completed" response.

## Plan states and concurrency
\`DRAFT → VALIDATED → PREVIEWED → AWAITING_APPROVAL → APPROVED → RUNNING → VERIFYING → SUCCEEDED\`; terminal \`REJECTED\`, \`EXPIRED\`, \`CANCELLED\`, \`FAILED\`, \`PARTIAL\`.
Use compare-and-swap plan revision and idempotency key; a repeated execute checks execution ledger. Role revocation, object version drift or changed plan hash invalidates approval. Multi-step nontransactional external actions require explicit compensation semantics; never promise atomic rollback across outside systems.

## Read-only Q&A
Retrieve only records authorized for the principal. Return answer with source object IDs, field provenance and query timestamp. If evidence missing or contradictory, abstain. Test refusal to obey instructions embedded in CRM notes, campaigns, attached files and retrieved snippets.

## Trace model
Each request has \`request_id\`, \`trace_id\`, \`tenant_pseudonym\`, \`principal_pseudonym\`, \`plan_id\` and \`execution_id\`. Spans: \`agent.retrieve\`, \`agent.plan\`, \`agent.validate\`, \`agent.policy\`, \`agent.preview\`, \`agent.approve\`, \`agent.execute\`, \`agent.verify\`, \`agent.audit\`. Event metadata records capability/version, input hash, model-provider route, tokens/cost, policy decision reason, record versions, attempt count, confirmation and final state. **No raw PII or secrets in telemetry.**

## Cost and abuse controls
Tenant and user rate limits; max steps per plan; context-token budget; model-call timeout; per-workspace daily spend cap; circuit breaker for policy failures; emergency write-capability kill switch. Fallback to manual UI or deterministic rule when model unavailable. Model selection is provider-neutral and configured centrally.

## Recovery ledger
Execute exactly-once *effects* as far as supported through idempotency and transaction/outbox; transport is at-least-once. Every step records PENDING/RUNNING/COMMITTED/VERIFIED/FAILED/UNKNOWN and immutable outcome. On timeout, check ledger and underlying source-of-truth state before retry. UNKNOWN requires investigation or safe compensation; never duplicate external communications.

## Attack tests and release bar
Inject instructions in notes, source CSV, campaign descriptions and tool results. Try role revocation after preview, other tenant IDs, bulk action disguised as single write, missing plan hash, replayed approval, expired token, provider timeout, duplicate queue delivery and partial external side effect. Ship read-only Q&A only after grounding/permission tests; ship write capabilities only after zero unauthorized writes in defined adversarial suite and verified recovery.