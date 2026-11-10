# Business Core

**AI-native business data infrastructure.** The marketing CRM is the first application, not the company. **Current state: planning and implementation contracts in progress; no claim of shipped functionality.**

## Start here
1. **[TEAM-START-HERE.md](TEAM-START-HERE.md)** — the full company plan, customer, product boundaries, ownership and handoff standard in one document.
2. **[DECISIONS.md](DECISIONS.md)** — explicitly agreed product decisions, technical implementation defaults and pending approvals.
3. **[Executive docs](executive/README.md)** — strategy, milestones and leadership decisions.
4. **[Business docs](business/README.md)** — initial customers, research, pilot operations, pricing hypotheses and competitor benchmark.
5. **[Engineering docs](engineering/README.md)** — read in implementation order, from canonical contracts through migration, CRM, agent security, testing and release.
6. **[AGENTS.md](AGENTS.md)** — rules for engineers and coding agents.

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
