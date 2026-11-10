# Product requirements v1 — implementable MVP boundary

Owner: Product + E1/E2/E3/E4/E5. Status: agreed *direction*, proposed *acceptance thresholds* pending pilot baseline. Requirement IDs (REQ-xxx) are defined in requirements-traceability.md; workflow steps and modules below are tagged with them.

## Problem statement
A small agency's business information exists in exports and spreadsheets with inconsistent field names, IDs and relationships. Traditional CRM onboarding asks users to design a schema and rebuild workflows. Business Core must turn a supplied export into a useful, editable and transparent workspace without sacrificing correctness or basic CRM capabilities.

## Personas
**Agency owner / operator** selects workspace, authorizes import, reviews mapping, sees team performance, controls roles, exports data.
**Marketer** creates or segments leads, associates contacts to campaigns, reviews campaign progress and activities.
**Salesperson** edits contacts, progresses deals through stages, logs activities, and finds their assigned records.
**Administrator** invites staff, changes roles, manages schemas/imports, audits privileged activity.
**Engineer/developer (platform customer later)** works through documented REST API and typed SDK; cannot bypass user tenancy.

## MVP workflow with observable outcome
1. [REQ-001] New authorized user creates workspace, sees choice to import or start empty.
2. [REQ-003] User uploads supported exports (CSV/ZIP CSV, XLSX, JSON arrays) without giving Business Core vendor credentials.
3. [REQ-004] Profiler identifies tables, types, candidate keys, relation candidates, bad rows and uncertainties. Candidate mappings include evidence and confidence but cannot write data.
4. [REQ-004, REQ-005] User confirms or adjusts target entities, field mappings, duplicate policy, relation handling. Unresolved/unsafe mapping cannot be executed silently.
5. [REQ-005] Validator shows sample transformed rows, import/reject/skip estimates, errors and affected schema versions. User approves immutable mapping/validation hashes.
6. [REQ-006, REQ-014] Worker stages and imports deterministically in chunks, retaining raw source, row provenance, per-row failures and checkpoint. Refresh or transient outage does not lose progress.
7. [REQ-006] Reconciliation reports `parsed = imported + quarantined + explicitly skipped` and relation/field loss statistics. User can inspect/download errors and navigate to imported data.
8. [REQ-007, REQ-008] CRM opens with contact/company list, record detail, lead create/edit, deal pipeline, campaign and segment basics, activity entry, core metric dashboard, record search/filter.
9. [REQ-001, REQ-013, REQ-015] Roles enforce permitted views/updates. User can inspect audit where authorized and export their own records and schema.
10. [REQ-009] Grounded read-only assistant answers an allowed question with linked source records or says evidence is insufficient; it cannot mutate without later governed-action phase.

## Required MVP modules
**Data core (REQ-002):** versioned types, objects, relations, tenant membership/roles, CRUD/filter/query, optimistic concurrency, basic API.
**Migration:** upload, scan/quarantine, profile, infer, editable mapping, validation, approval, execution, reconciliation, recovery.
**CRM:** contacts, companies, leads, deals, pipeline, campaign metadata, saved segments, notes/activities, basic dashboard, role/access and settings. “Campaign metadata” does not imply email delivery or ad platform API.
**UX:** guided but fully capable navigation, searchable records, useful empty states, keyboard accessibility, clear error messages and recovery.
**AI:** model provider adapter for inference, schema-constrained suggestions, read-only authorized grounded search. No model-generated SQL execution.

## Explicit non-goals for first customer pilot
Direct sync to all CRMs; calendar/email sending; universal external automation; arbitrary SQL queries; autonomous purchases/communications; cross-tenant learning; predictive ROI promise; custom model training; dedicated graph DB; microservices or Kubernetes; enterprise SSO unless pilot demands it. Home-service workflows and Housecall Pro imports are research/phase 5 candidates.

## Behavior and quality
- Correctness beats apparent magic: ambiguous field/key/relationship inference must request review.
- Feature access not hidden behind AI assistant; manual workflow must always work.
- Never lose rows silently. Rejected rows must have table/row/error and remediation path.
- All tenant-dependent operations are authorized at server and DB boundaries.
- Data stays portable: export objects, relationships and schema with manifest/checksums.
- Nontechnical usability benchmark: at least five pilot tasks, record independent success and time rather than assuming intuitiveness.
- Avoid unbounded model spend: budgets, timeouts, fallbacks to manual mapping.

## MVP acceptance scenarios
S1: clean two-file import yields matching counts, linked company/contact records, browseable UI.
S2: invalid date/duplicate key import surfaces exact review and quarantine, never silent deletion.
S3: interrupted import resumes without duplicate objects and produces reconciled count.
S4: role from tenant B cannot read record/preview/agent context from tenant A.
S5: marketer segments leads and creates campaign metadata; metric definitions and missing values remain honest.
S6: agent answer cites authorized rows and rejects injected instructions in source notes.

## Phase expansion boundaries
MVP spans Phases 0–2 (gates G0–G2). Phase 2 completes it with CRM hardening, basic deterministic workflow automation and the read-only assistant. Later phases are post-MVP:
Phase 3: platform/migration as standalone API product; governed typed agent write capabilities and approval trace viewer.
Phase 4: ontology explorer, backtested forecasts, scenario simulations.
Phase 5: permissioned aggregate data products, other industries, integration marketplace based on demand.

## Definition of successful customer proof
A representative consented unfamiliar export becomes a usable workspace without hand editing database tables; no unaccounted records; a marketer completes the five workflow tasks; a buyer confirms the time/cost saved. Do not declare proven fit from a technical demo alone.