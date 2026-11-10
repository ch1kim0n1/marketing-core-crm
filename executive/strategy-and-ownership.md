# Executive operating brief — Business Core

**Status:** company direction agreed; financial and market numbers are hypotheses. Keep this short enough for leadership handoff.

## Objective
Build AI-native business data infrastructure that makes fragmented customer data usable by humans and authorized agents, without requiring database administration. Four commercial product families share one semantic and authorization foundation: data platform, adaptive migration, ontology/predictive intelligence and modular CRM.

## Strategic sequencing and rationale
**Wedge:** marketing agencies with painful exports/onboarding. The CRM is the customer-facing demonstration of broader infrastructure value. **Why first:** small team, understandable workflows, accessible buyers and clear import-time metrics. **Potential expansion:** standalone migration APIs and domain ontology/intelligence, then home-services templates and consent-bound benchmark products. Avoid expansion until pilots demonstrate repeated value.

## Executive decision rights
| Decision | Responsible | Evidence required |
|---|---|---|
| Product scope, launch commitment, priorities | Founder/product lead | customer outcomes, engineering estimates |
| Architecture, security, performance feasibility | Technical lead | ADR and tests |
| Customer segment, pricing validation and packaging | Commercial lead | interviews, pilots and unit economics |
| Customer data use and third-party model policy | Executive + security | legal/privacy review |
| External production release | Executive + technical lead + security | documented G0–G2 release evidence |

## Delivery gates
G0 foundation: secure tenant model, typed contracts, local reproducibility, CI.
G1 vertical slice: unfamiliar export → reviewed mapping → replay-safe import → reconciled records → useful workspace.
G2 pilot CRM: five essential tasks, clear recovery and permissions, verified technical reliability.
G3 agent writes and standalone API: typed authorization/preview/approval, trace and recovery.
G4 predictive intelligence: reproducible backtests and calibrated uncertainty.
G5 expansion: actual buying demand, data-use rights and sustainable margin.

No gate is passed merely because documents are written.

## First 90 days — directional plan
Days 1–30: resolve critical ADRs, define contracts, synthetic datasets, prototype importer and first demo.
Days 31–60: complete guided CRM workflows, source lineage and reliability/UX testing; recruit pilot agencies.
Days 61–90: run consented pilot imports, measure manual effort saved, catch failure modes, validate budget and pricing, choose next release by evidence.

## Leadership scorecard
Weekly: committed vs completed critical path; G0–G2 blockers; unresolved design/security decisions; number of qualified agency interviews; consented pilot datasets; import reconciliation rate; median time from file upload to usable CRM; unassisted task completion; data/LLM cost per pilot; P0/P1 risk. Report actual measurement and cohort size, not invented targets.

## Critical risks and mitigations
Bad mapping silently corrupts business records → immutable, human-approved mappings and reconciliation.
Incumbents have massive CRM features → compete on migration and time-to-value, not blanket feature parity claims.
Model errors cause unauthorized actions → model proposes, policy/typed executor controls writes.
Cross-tenant leaks → DB RLS, composite FKs, strict permission tests.
Low willingness to pay → validate before building expensive expansions.
Complexity from multiple product families → common platform kernel, narrow first vertical slice.

## Escalation
Any customer-facing product commitment, pricing change, data-use policy, extraordinary expenditure, or unresolved conflict between product and security is executive-owned. Technical design defaults should be resolved by engineering ADR instead of waiting for founder input. See root DECISIONS.md for named owners and pending approvals.