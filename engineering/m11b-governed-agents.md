# M11b governed AI workforce

Status: built in M11b (contract v14). Covers typed change plans, the
propose, approve, reject and undo lifecycle, plan hash tamper detection,
delegation rules that can run safe plans without a person, the action log
and the live management summary. Decision D-010. The machine readable
contract is packages/contracts/openapi.json; the port interfaces are the
M11b section of packages/contracts/src/domain-ports.ts. The schema is
migration packages/db/migrations/0009_m11b_governed_agents.sql.

## What M11b adds

- Plans: a person (or the assistant) proposes a plan of 1 to 25 typed
  steps. Compiled code validates every step at proposal time. The plan
  waits in a queue until someone with the approve capability decides it,
  unless a delegation rule runs it at once.
- Approval: an approver sees a before and after preview of every step and
  approves or rejects. Approval re-runs the stored steps in one
  transaction under the approver's own capabilities.
- Undo: a finished plan can be undone once. Steps run in reverse and each
  one either restores its change or is skipped with a reason when the
  record moved on.
- Delegation: workspace admins set a mode per step type: approve (a person
  decides), auto (runs at proposal inside a daily step limit) or never
  (the step type is refused in plans).
- Action log: GET /v1/agent/actions lists every proposed, executed,
  failed, rejected and undone event with the actor and their role.
- Management summary: GET /v1/management/summary gives a live count of
  people activity, agent work, imports and record changes for a window of
  1 to 90 days.

## What a plan is

A plan is a title plus an ordered list of steps. Each step is one typed
change that maps to an existing audited repository write:

| Step type | Input | Effect | Capability needed |
|---|---|---|---|
| `object.create` | `type_key`, `data` | Creates one object of a published type | `object:create` |
| `object.update` | `object_id`, `patch`, `expected_version` | Patches top level data fields of a live object | `object:update` |
| `deal.move_stage` | `object_id`, `to_stage`, `expected_version` | Moves a deal to a pipeline stage | `object:update` |
| `relation.create` | `relation_type_key`, `source_id`, `target_id` | Links two live objects | `relation:create` |

Step rules enforced at proposal:

- Unknown step types and unknown keys are VALIDATION_ERROR.
- `object.create` requires a published type key and data that passes the
  same schema validation as POST /v1/objects. Nothing is written.
- `object.update` requires a live, unarchived object the caller can read,
  a patch of 1 to 20 top level data fields (no key starting with an
  underscore) and a result that still validates against the type schema.
- `deal.move_stage` requires a deal object and a stage key of the tenant
  pipeline (the oldest pipeline object).
- `relation.create` requires a known relation type and two live objects.
- A step whose type is set to `never` in the delegation rules is refused
  with VALIDATION_ERROR "This kind of change is turned off for AI
  plans."
- At most 50 open plans per workspace; beyond that proposal is CONFLICT.
- A PROPOSED plan older than AGENT_PLAN_TTL_HOURS (default 24) reads as
  EXPIRED and can no longer be approved or rejected.

What a plan can never do: archive or delete a record, send email, run an
import, change a schema, create or revoke API keys, change workspace
settings, or touch another tenant. Those operations have no step type, so
they cannot be expressed. The model can only ever propose these four step
types.

## Plan lifecycle

| State | Meaning | How it is reached |
|---|---|---|
| PROPOSED | Waiting for a decision | Created by POST /v1/agent/plans or /v1/assistant/plan, or stored after an auto run failed |
| EXPIRED | PROPOSED past expires_at | Computed on read, never stored |
| DONE | Every step ran | Approved and executed, or auto run at proposal |
| FAILED | A step failed and everything rolled back | Approved and the executor hit a domain error; recorded in a second transaction |
| REJECTED | A person refused it | POST /v1/agent/plans/{id}/reject |
| UNDONE | A DONE plan was reversed | POST /v1/agent/plans/{id}/undo |

Transitions are one way. A decided plan cannot be approved, rejected or
executed again (409 CONFLICT). A FAILED or REJECTED plan cannot be undone.
Only a DONE plan that has not been undone can be undone, once.

Approval in detail:

1. The plan is loaded (404 for unknown ids and for plans the caller may
   not see). State and expiry are checked (409 CONFLICT).
2. plan_hash = hashPlanSteps(steps) is recomputed from the stored steps
   and must match the stored hash. A mismatch refuses with 409 CONFLICT
   "The plan changed since it was proposed." and the plan stays PROPOSED.
3. The approver must hold the underlying capability of every step type
   present (403 otherwise, plan stays PROPOSED).
4. Steps run in order inside one tenant transaction. Any domain error
   (VERSION_CONFLICT, VALIDATION_ERROR, NOT_FOUND) rolls everything back.
   The API then opens a new transaction and records a FAILED execution
   with the failed step and the later steps as skipped.
5. On success the execution and its step results are recorded in the same
   transaction and the plan becomes DONE.

Auto at proposal: when every step type has mode `auto` and the per type
count of auto steps already run today plus this plan's steps of that type
is within daily_limit (default 20), the plan is created with auto true and
executed immediately under the proposer's own capabilities. The response
is DONE. If the auto run fails, the writes roll back and the plan is
stored PROPOSED with auto false so a person can look at it.

## Delegation rules

GET and PUT /v1/workspace/agent-authority read and replace the whole
rules object stored in workspace_settings.agent_authority:

```json
{
  "object.update": { "mode": "auto", "daily_limit": 2 },
  "deal.move_stage": { "mode": "approve" },
  "object.create": { "mode": "never" }
}
```

- A missing step type means mode `approve`: a person decides every plan
  containing it.
- `auto` runs matching plans at proposal inside daily_limit executed
  steps of that type per UTC day (1 to 500, default 20). Beyond the limit
  the plan queues for approval.
- `never` refuses any plan containing that step type.
- daily_limit is only valid with mode `auto`; unknown keys, unknown modes
  and out of range limits are VALIDATION_ERROR.
- Only workspace:admin can change the rules, and only with a sign-in
  token. API keys can never set authority.

## Who can do what

Capabilities: `agent:plan` proposes and reads the action log;
`agent:execute` approves, rejects, undoes and sees every plan.

| Role | Propose | See plans | Approve, reject, undo | Action log | Set authority | Management summary |
|---|---|---|---|---|---|---|
| owner | yes | all | yes | yes | yes | yes |
| admin | yes | all | yes | yes | yes | yes |
| member | yes | own only | no (403) | yes | no | no |
| viewer | no (403) | no (403) | no | no (403) | no | no |

Additional rules:

- GET /v1/agent/plans returns every plan to agent:execute holders and only
  the caller's own plans to agent:plan only holders. GET one plan answers
  404 for a plan the caller may not see.
- Approve, reject, undo and PUT authority require a sign-in token. Any
  API key gets 403 FORBIDDEN "API keys cannot decide or run plans." A
  write API key can propose; the plan belongs to the key's creator
  principal.
- Previews show before and after values only to callers who can read the
  records (agent capability plus object:read). Everyone else sees the
  summary sentences with empty changes.
- The management summary needs audit:read (owner and admin).

## Undo rules

Undo runs steps in reverse order. Each step checks that the record is
still exactly what the plan left behind before reversing it:

- `object.create`: the created object is archived when its version still
  equals the version the plan wrote; otherwise the step is skipped.
- `object.update` and `deal.move_stage`: the previous field values are
  written back through objects.update with expectedVersion = the version
  the plan produced, but only when the object's current version still
  equals it; otherwise the step is skipped.
- `relation.create`: the relation is deleted when it still exists;
  otherwise skipped.

Every step ends `undone` or `skipped` with a short reason and no record
values. The plan becomes UNDONE either way, so a partially undoable plan
is still closed and visible in the action log.

## Audit events

Every plan write records one audit event in the same transaction:
target_type `agent_plan`, target_id the plan id.

| Event | Capability | Outcome |
|---|---|---|
| proposed | `agent:plan` | `proposed` |
| approved and ran | `agent:execute` | `executed` |
| failed run | `agent:execute` | `failed` |
| rejected | `agent:execute` | `rejected` |
| undone | `agent:execute` | `undone` |

The action log (GET /v1/agent/actions) unions these events newest first
and joins the actor's role name and accepted invitation email. Executed
entries list up to 5 touched record ids from the stored step results.
Record values never appear in plan rows, step results beyond previous
values of patched fields, audit events or logs.

## What the model can and cannot do

POST /v1/assistant/plan asks the workspace model (BYOK key or the server
provider, same as ask) for typed steps. The flow:

1. ai_enabled check first: AI off answers 403 AI_DISABLED before any
   retrieval or model call.
2. A model must be configured, else 503 NOT_CONFIGURED. The shared daily
   cap with ask applies.
3. Retrieval is the same read-only, authorized, field limited retrieval
   ask uses.
4. The model must answer in a strict schema listing only the four step
   types and may only reference record ids from the retrieved set;
   anything else is VALIDATION_ERROR "The assistant suggested a record it
   was not given."
5. The output goes through the same step validation as a hand written
   plan, then the same propose path with source `assistant`.

The model cannot execute anything, cannot name a step type outside the
four, cannot see records the caller cannot read, and its raw output is
never stored or logged. It still cannot archive, delete, email, import,
change schema or settings, because no step type expresses those.

## How to test

- tests/integration/m11b.test.ts runs the whole lifecycle on real
  Postgres through the API: propose all four step types, visibility per
  role, approve with record, history and audit assertions, undo,
  second decision conflicts, hash tamper through a direct SQL rewrite,
  atomic failure on a stale version, expiry, delegation auto limits and
  never, API key rules, tenant isolation, AI_DISABLED, the action log and
  the management summary.
- tests/security/m11b.test.ts checks RLS on all four agent tables, the
  storage CHECK constraints, the agent_authority JSON object rule, the
  runtime role's plan_hash grant, and the API proposal guards (destructive
  step types, foreign ids, stray keys, API key decisions).
- tests/integration/harness/seed.ts now publishes the crm-types fixture
  too, so harness tenants have the pipeline and relation types the agent
  steps need.
- scripts/staging-smoke.mjs has a guarded m11b step: pending count,
  authority and summary must answer 200, then one object.update plan on
  a smoke contact (the smoke deal as fallback) is proposed and rejected.

## Rollback notes

There is no down migration. To back out M11b behavior, revert the API and
web changes; the 0009 columns and tables are additive and harmless when
unused (agent_authority defaults to {}, plan columns have defaults). The
action log and summary read only existing audit and agent tables, so an
older API simply stops serving the new routes. Do not drop the agent
tables while plans exist; export or let them expire first if the data
matters.

## Honest limits

From contract section 5, plus what the tests pin down:

- The model call path is verified only with fake models in tests plus one
  live call on staging; plan quality is not measured.
- Agents cannot archive, delete, email, import, change schema or
  settings.
- The proposer's capabilities are checked at proposal and the approver's
  at approval; there is no per-agent identity yet, so a plan approved by
  a powerful admin runs with that admin's reach.
- bc_runtime holds UPDATE on agent_plans by design; stored steps can be
  rewritten at the SQL layer. Approval detects this through plan_hash and
  refuses, but prevention relies on the hash check, not column
  immutability.
- Previews are computed live, so a stale plan shows what it would change
  today, not what it would have changed at proposal time.
