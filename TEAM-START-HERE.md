# Business Core — team start here

**Status:** product strategy agreed in planning; technical contracts are proposed baselines until ADR signoff. This repository is a blueprint, not proof of a shipped product. **Read this before asking the founder for context.**

## The entire company in one paragraph
Business Core is an AI-native business data infrastructure platform. Companies already own scattered, inconsistent business data; moving it into useful software is slow, expensive, error-prone, and requires manual schema and workflow setup. Business Core reconstructs a customer's business model from supplied data, validates it with the user, creates a usable workspace, and exposes the same permissioned data and actions to applications and agents. **The marketing CRM is our first application and proof of value—not the whole company.**

## Four independently valuable products
1. **Universal Data Platform:** tenant-safe, schema-flexible business records, relationships, authorizations, provenance, APIs and SDKs. PostgreSQL is our storage engine; we are not inventing a new DBMS.
2. **Adaptive Migration Engine:** customer-provided CSV/XLSX/JSON/ZIP → source profiling → evidence-backed mapping → user review → deterministic staged import → reconciliation and recovery. Direct vendor integrations follow later.
3. **Ontology & Predictive Intelligence:** a semantic business graph, provenance-aware metrics, backtested forecasting and scenario analysis. Predictions are model-derived with uncertainty, never LLM-invented numbers.
4. **Modular CRM:** initial user-friendly marketing/sales application: contacts, companies, leads, deals, pipelines, campaigns, segments, activities and reporting. Home services is a potential second vertical, not the MVP.

Shared technical advantage: semantic schema compiler, agent-ready capability layer, policy-aware deterministic action execution, traceability and fault recovery. Do not confuse a model-generated suggestion with a trusted write.

## Who it's for now
**Initial hypothesis:** 2–20-person marketing agencies with messy exports, multiple spreadsheets and no dedicated CRM administrator. Buyer: owner/operations leader. Users: marketers, salespeople and account managers. Promise: **“Bring your data. Get a CRM that already understands your business.”** This remains conditional on supported formats, explicit review, and actual import quality.

## MVP: one complete proof
Upload a representative unfamiliar export; inspect proposed objects, relationships, field mappings and errors; approve changes; import deterministically; reconcile every row; open a useful CRM workspace; find and edit records; perform basic marketing workflow; ask authorized, grounded read-only questions. Nontechnical users must complete this without reading the architecture.

**Not MVP:** universal live vendor sync, autonomous email sending, broad vertical templates, self-modifying database engine, unverified predictive claims, cross-tenant data sharing, complete parity with HubSpot or Salesforce.

## Roles and routes
- **Executives:** read executive/README.md and company-vision.md; own budget, release gates, staffing, explicit data-use and positioning decisions.
- **Business and GTM:** read business/README.md, market-positioning.md, pricing-and-gtm.md; own buyer interviews, pilot design, competitor benchmark, evidence and positioning claims.
- **Engineers:** read engineering/README.md in order; start with canonical-contracts.md, product-requirements-v1.md, architecture, API contracts, DB DDL, migration, UX, security, five-engineer-handoff and integration tickets. Implementation waits for ratified architecture choices, not for founder narration.

## Priority order
1. Safe import → visible, correct data → productive workspace.
2. Reliable CRM workflows, understandable UX and recoverable errors.
3. Read-only grounded AI; separately, governed AI writes.
4. Standalone migration/platform APIs and ontology.
5. Backtested intelligence and authorized industry insights.

## How decisions work
This repo must clearly distinguish **AGREED PRODUCT REQUIREMENTS**, **ENGINEERING DEFAULTS**, **OPEN COMMERCIAL DECISIONS** and **MEASURED RESULTS**. See DECISIONS.md. Engineers may implement reversible defaults behind documented interfaces; product or policy changes require the owner. No one promises customers unsupported features, customer data sharing or guaranteed outcomes.

## Handoff standard
A task is actionable only with inputs, outputs, field schemas, exact file ownership, failure behavior, security obligations, fixtures, test commands, acceptance gate and dependencies. Engineering questions that are already answered here should be resolved through links and ADRs; truly new choices go to the decision register.

## 30/60/90-day operating intent (planning targets, not commitments)
Days 1–30: contracts, secure foundation, golden migration vertical slice and first reproducible demo.
Days 31–60: guided UX, usable CRM functions, permissions, pilot workflow tests and hardening.
Days 61–90: consented pilot trials, measure activation and migration correctness, prioritize gaps based on evidence. Dates shift if security or correctness gates fail.

**Source of truth:** executive/ owns why and strategic authority; business/ owns buyers and commercial validation; engineering/ owns exact build behavior. Root files coordinate them.