# Business Core

**AI-native business data infrastructure.** The marketing CRM is the first application, not the company. **Current state: the first marketing-CRM slice is built and tested locally and runs on a private staging environment. It is not released, has no pilot customer, and its sign-in still uses a mock identity provider. See [CHANGELOG.md](CHANGELOG.md) for what each milestone built, how it was checked, and what is still not proven.**

## Start here
1. **[TEAM-START-HERE.md](TEAM-START-HERE.md)** — the full company plan, customer, product boundaries, ownership and handoff standard in one document.
2. **[DECISIONS.md](DECISIONS.md)** — explicitly agreed product decisions, technical implementation defaults and pending approvals.
3. **[Executive docs](executive/README.md)** — strategy, milestones and leadership decisions.
4. **[Business docs](business/README.md)** — initial customers, research, pilot operations, pricing hypotheses and competitor benchmark.
5. **[Engineering docs](engineering/README.md)** — read in implementation order, from canonical contracts through migration, CRM, agent security, testing and release.
6. **[AGENTS.md](AGENTS.md)** — rules for engineers and coding agents.

## What it looks like
Screens from the current build, with invented sample data. The pipeline and workspace screens come from the real API with a synthetic demo workspace; the assistant, tour and command palette were captured against the in-repo mock API. These are screenshots of work in progress, not a release.

![Pipeline board with five stages](docs/screenshots/pipeline.png)
*Sales pipeline: deals by stage with totals. Cards move by mouse or keyboard, and a move can be undone.*

![Workspace overview with metric cards](docs/screenshots/workspace.png)
*Workspace overview: every number shows how it is counted and links to the records behind it.*

![Assistant answer with sources](docs/screenshots/ask.png)
*Assistant: answers only from records the person can see, always with sources, and cannot change anything.*

| | |
|---|---|
| ![First-run guided tour](docs/screenshots/tour.png) | ![Command palette](docs/screenshots/command-palette.png) |
| *First-run tour: five calm scenes, skippable, keyboard friendly.* | *Command palette (Ctrl or Cmd+K): jump anywhere or run a command.* |

![Pipeline board in dark mode](docs/screenshots/pipeline-dark.png)
*Dark mode and three text sizes, saved per person.*

## What Business Core builds
| Product family | Customer value |
|---|---|
| Universal Data Platform | Flexible tenant-safe object/relationship data, permissions, semantic schema and APIs |
| Adaptive Migration Engine | Inspect uploaded exports, infer/review/compile mappings, import deterministically, reconcile and recover |
| Ontology & Predictive Intelligence | Explain business relationships, source-grounded metrics, backtested forecasts and scenarios |
| Modular CRM | Full-featured but approachable marketing-first application; other verticals after validation |

Shared foundation: semantic catalog/schema compiler, governed action capabilities, deterministic AI-intent execution, provenance, observability and recovery.

## Initial wedge and explicit scope
Hypothesis: 2–20 person marketing agencies. First proof: customer-supplied export → reviewed relationships and field mappings → safe, reconciled import → usable CRM → lead/campaign/deal workflows → read-only grounded AI. This is **not** universal live integrations, self-executing LLM SQL, unrestricted autonomous agents, or a new database engine.

## Product stages
0. Secure tooling, tenancy, contracts and fixtures.
1. Complete migration-to-workspace vertical slice.
2. Marketing CRM pilot, usability and read-only assistant.
3. Standalone infrastructure APIs and approval-gated agent writes.
4. Ontology, forecasts, scenario intelligence.
5. Permissioned benchmarks and additional verticals if customers demand them.

For engineering readiness, see the [handoff audit](engineering/handoff-audit.md) and [release checklist](engineering/decision-ready-release-checklist.md). The documentation is a design; only CI/test artifacts establish that a feature works.
