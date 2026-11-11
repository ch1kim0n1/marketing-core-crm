# M11d: one-click setup and reusable playbooks

M11d adds two small workflows on top of the existing import pipeline.
A workspace member can upload up to ten import files at once and watch the
system drive each one through mapping, validation and approval. When the
rules say the data is safe, the system approves it without asking. Anything
uncertain stays in a review queue for a person. Separately, a workspace can
install twelve starter checklists and edit them, or write its own playbooks
and run them against records.

## What was built

### Setup runs

`POST /v1/setup/runs` accepts a list of up to ten imports (by `import_id`) in
one idempotent request. Each run is a row in `setup_runs` plus one
`setup_run_imports` link per import. A worker loop claims run ids from
`worker_private.setup_queue`, which stores ids and timing only, never file
contents. For each item the orchestrator advances the ordinary import state
machine: it asks the worker for a mapping proposal, posts the proposal,
validates, and only then decides whether to approve. It never skips the
normal endpoints, so every auto-approved import still produces the usual
validation report, approval row, execute call and audit events.

A run moves `RUNNING` to `DONE`, `NEEDS_REVIEW` or `FAILED` as items finish.
`GET /v1/setup/runs/:id` is safe to poll; it returns per-item status,
reasons and record counts, plus a run summary with `records_by_type`,
`imports_complete` and `imports_total`.

### Automatic rules

The setup loop applies the same checks to every item, in order:

| Item state | Condition | Action | Reason shown |
| --- | --- | --- | --- |
| mapping proposed | every source column maps and minimum confidence is at least `SETUP_MIN_CONFIDENCE` (default 0.8) | post the mapping and validate | `auto_mapped` |
| validated | zero or few invalid rows, see below | approve and execute through the normal endpoints | `auto_approved` |
| mapping proposed | any column has no target or confidence is below the threshold | leave the item alone | `needs_review` with the unmapped columns named |
| validated | invalid rows over `SETUP_MAX_INVALID_PERCENT` (default 5 percent) or over `SETUP_MAX_INVALID_ROWS` (default 200) | leave the import in `AWAITING_APPROVAL` | `needs_review` with the row counts |
| any state | validation fails or the import fails | mark the item `failed` | the import's own error code |
| import already complete | a person finished it through the normal UI | mark the item `complete` | none |

An import that needs review stays exactly where a person left it. When a
person finishes the mapping, validation or approval through the normal
endpoints, the next setup tick sees the change and updates the item.

### What is never automatic

- Imports over the invalid-row limits stay in `AWAITING_APPROVAL`. A person
  approves or rejects them.
- Files the proposer cannot map confidently are never force-mapped. The
  mapping proposal stays available for a person to edit.
- Duplicate-key collisions and quarantined rows still follow the normal
  import rules; setup does not change them.
- Setup never deletes or edits records. Undo only rolls back imports that
  the run itself completed.

### Undo

`POST /v1/setup/runs/:id/undo` rolls back every import the run completed,
in reverse order. Records the import created are archived the same way a
manual import rollback archives them. A record a person edited after the
import keeps its edits and is counted as kept, not deleted. A second undo
on the same run returns `409`. Undo is refused while the run is still
`RUNNING` or `NEEDS_REVIEW`.

### Playbooks

A playbook is a titled, ordered checklist of steps stored per tenant. Twelve
starters ship in `packages/domain/src/playbooks.ts` with stable keys such as
`new-lead-first-response`; `POST /v1/playbooks/starters` installs them once
and is idempotent. A workspace admin can also `POST /v1/playbooks` with a
custom `key`, title, optional `applies_to` (`contact`, `company`, `deal`,
`campaign` or empty) and steps; duplicate live keys return `409`, archived
playbooks free their key, and archiving is done through `PATCH`.

A run ties one playbook to one record. `POST /v1/playbooks/:id/runs` takes an
`object_id`, snapshots the playbook's steps into `steps_snapshot`, and
starts in state `OPEN`. One open run per playbook and record pair; a second
start returns `409`. Editing the playbook later does not change a started
run, because the run keeps its snapshot. Ticking a step records who did it
and when; ticking the last step moves the run to `DONE`, unticking reopens
it, and `POST /v1/playbook-runs/:id/cancel` ends it as `CANCELLED`.
`GET /v1/playbook-runs` filters by `object_id`, `state` and `mine`.

Record labels prefer the record's email, then its title, then `record ` plus
the first eight characters of the object id, so lists stay readable.

### Agent step

Plans can include a `playbook.start` step that names a playbook and a record.
Like other write steps it follows the workspace authority setting: with
`approve` a member can propose and an approver executes; with `never` the
proposal is refused. The proposer needs `agent:plan` plus `object:update`.
Undoing an agent run cancels the playbook run while no step has been
ticked, and skips it once a person has worked on it.

## Audit

Setup and playbook actions write the normal audit events: `setup_run`
events for start, item progress and undo, plus the usual import approval
and execute events for each auto-approved file. Audit rows store ids,
hashes and counts only, never cell values from the imported files.

## How to test

- `pnpm exec vitest run --config tests/integration/vitest.config.ts tests/integration/m11d.test.ts`
  covers the setup happy path, review boundaries, undo, permissions,
  idempotency, audit contents, playbook lifecycle and the agent step.
- `pnpm test:security` covers RLS on the new tables, tenant isolation,
  the setup queue shape, purge behavior and foreign-id injection.
- `node scripts/staging-smoke.mjs` (inside the deployed api container)
  runs the guarded M11d step: list runs, install starters, start and
  cancel one playbook run.

## Rollback

M11d adds tables and routes only; nothing in earlier milestones depends on
them. To disable the automatic loop set `SETUP_AUTO_ENABLED=0` and restart
the api and worker. Runs already in progress stop advancing; their imports
remain in whatever state the normal import machine left them, and a person
can finish them by hand. To remove the feature entirely, drop the M11d
tables and revert the api routes; imports and records created before the
drop are untouched because setup never bypassed the normal pipeline.

## Honest limits

From the M11d contract section 5:

- Setup handles at most ten imports per run.
- The mapping proposer still decides what it can map; setup only acts on
  its proposal. A weak model still leaves files in review.
- The invalid-row rules are thresholds, not a judgement of data quality. A
  file with 4 percent bad rows still auto-approves.
- Undo restores what the imports created; it does not rebuild edits a
  person made on top of imported records.
- Playbooks are checklists, not automation. Ticking a step records intent;
  nothing sends email or moves a deal by itself.
