# Marketing CRM: build specification

Status: proposed | Owner: E3 | Phase: 1–2 | Dependencies: object model, authz, migration output

## Product contract
An imported workspace must immediately expose contacts, companies, leads, deals, pipelines, campaigns, segments, activities and dashboards. Users can create, read, update, archive, filter, sort, search and export authorized records. The CRM is a client of Data Core capabilities; it must not own a second shadow database.

## Canonical object types
Contact: name, email?, phone?, company relation?, lifecycle_stage, source, owner. Company: name, domain?, industry?, owner. Lead: contact?, company?, status, source, score?, owner. Deal: title, amount_minor?, currency, stage, expected_close?, contact/company relation, owner. Pipeline: name, ordered stage definitions. Campaign: name, channel, budget_minor?, start/end, status. Activity: type, actor, occurred_at, object relations, notes. Segment: name, versioned filter AST, membership policy. All fields have schema metadata, visibility and audit semantics. Currency values use integer minor units and explicit currency; never floating-point money.

## Screens and behaviors
- Welcome: connect/import, demo workspace, create empty workspace; show honest import support limits.
- Import wizard: file upload → detected tables → mapping/relation preview → validation report → explicit approval → progress → reconciliation → workspace.
- Home: customizable widgets; empty states explain next action; every metric links to its source records.
- Records: table/list and detail views, saved filters, search, pagination, bulk edit with preview and authorization checks.
- Pipeline: kanban and list; drag/drop changes stage via version-checked API; optimistic UI rolls back on conflict.
- Campaigns: campaign overview, audience segment, spend and performance with provenance; no fabricated attribution.
- Activity timeline: events in time order, actor, linked objects, source provenance.
- Settings: schema customization, role grants, data export, import history, audit, integrations.
- Assistant: read-only grounded Q&A in phase 2, with record citations; write actions require typed intent, preview and approval in phase 3.

## Example workflows
W1: Agency imports 2 CSVs containing 500 contacts and 60 companies. System proposes company join via domain, user approves, imports and opens contact list; source row lineage remains inspectable.
W2: Marketer filters leads by campaign and status, saves segment, creates campaign. UI shows exact inclusion criteria and membership count.
W3: Sales rep moves a deal to Won. Concurrent modification returns 409; UI presents refresh/reapply, never silently overwrites.

## Component/API mapping
apps/web routes: /onboarding, /workspace/[id], /contacts, /companies, /leads, /deals, /campaigns, /segments, /settings/imports.
apps/api modules: crm views, record query, pipeline transitions, campaign CRUD. Domain CRUD delegates to packages/domain and packages/db. All mutations use tenant-scoped authz and audit. Use generated API client and Zod contracts; no direct browser database credentials.

## Nonfunctional
Keyboard navigation, semantic controls, WCAG 2.2 AA target, responsive layout, loading/empty/error states, reversible bulk actions where feasible, timezone-aware dates, export of user-owned data. Avoid hiding capabilities: progressive disclosure rather than removing features.

## Acceptance and tests
E2E import-to-first-contact; lead creation; saved segment with expected IDs; deal stage concurrency; campaign with missing attribution; unauthorized access; 10k-row paginated table; network interruption and retry; keyboard-only onboarding; screen reader labels. Gate: all critical flows pass against seeded synthetic tenants and no cross-tenant data exposure.
