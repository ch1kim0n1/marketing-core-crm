# Decisions and assumptions — Business Core

**This document prevents accidental invention of settled decisions.** Product direction was explicitly agreed in prior planning. All architecture selections are an implementable recommendation unless the team records signed approval. “Open” does not mean “engineers must ask the founder”; the named role should decide, document the rationale, and unblock work.

## Agreed scope (product-level direction)
| Key | Decision | Consequence |
|---|---|---|
| P-001 | Business Core is an AI-native business data infrastructure company, not only a CRM | Build platform primitives free of CRM-specific assumptions |
| P-002 | Four product families: universal data, adaptive migration, ontology/intelligence, modular CRM | Separate module boundaries and sellability |
| P-003 | Marketing agency CRM first, home services after MVP validation | Focus first customer research and demo |
| P-004 | Customer-provided exports are the initial migration interface | Do not promise all vendor APIs |
| P-005 | AI suggests; deterministic validation and users authorize material data changes | No model-written SQL or unreviewed destructive actions |
| P-006 | UI must remain fully functional for nontechnical marketers | Guided progressive disclosure, visible errors and recovery |
| P-007 | PostgreSQL underlies the data platform; no new engine from scratch | Use relational integrity, JSONB extensibility |
| P-008 | Cross-tenant learning/benchmarks require appropriate consent and safeguards | Disabled by default |
| P-009 | Documents split into executive/, business/, engineering/ with complete engineering handoff | Keep high-level areas focused; engineering implementation-ready |

## Default engineering baseline — proceed under review, record ADR
| Key | Default | Detailed ADR | Owner | Revisit trigger |
|---|---|---|---|---|
| E-001 | pnpm + Turborepo TypeScript monorepo | ADR-001 | Tech lead | material tooling incompatibility |
| E-002 | Next.js + React; UI kit is a vendored copy of Twenty CRM's `twenty-ui` (MIT, owner request 2026-11-09); Tailwind for layout only. No code from the AGPL parts of Twenty | none yet (design-system ADR) | E3 | proven severe UX/performance issue |
| E-003 | Fastify + Zod + generated OpenAPI/TS SDK | ADR-002 | E4 | team capability or contract tooling gap |
| E-004 | PostgreSQL + JSONB + explicit SQL migrations (Kysely) + tenant RLS | ADR-003, ADR-004, ADR-011 | E1 | performance evidence or compliance |
| E-005 | PostgreSQL-backed durable import jobs before distributed orchestrator | ADR-006 | E2/E5 | observed queue/workflow bottleneck |
| E-006 | S3-compatible object storage, immutable artifact checksum | ADR-007 | E5 | infrastructure decision |
| E-007 | OIDC-compliant identity; provider-swappable adapter; local test issuer | ADR-005 | E1/E5 | enterprise identity requirements |
| E-008 | Python only where ML/statistics benefits; Rust only measured hotspots | none yet | E4 | confirmed performance ceiling |
| E-009 | OpenTelemetry + GitHub Actions + Compose locally; containers for delivery | ADR-009 | E5 | production environment selection |
| E-010 | Graph is typed PostgreSQL edges initially, not Neo4j by default | ADR-003 | E1 | measured graph bottleneck |
| E-011 | At-least-once jobs and events, transactional outbox/idempotency | ADR-010 | E2/E5 | workflow requirement change |

ADR-008 (provider-neutral model adapter) has no E-default; its provider choice is O-006. ADRs are in [architecture-decisions-and-open-questions.md](engineering/architecture-decisions-and-open-questions.md).

**Start-coding rule (applies to every document in this repo):** E-defaults and their ADRs may be implemented now, behind documented interfaces and adapter seams, while the ADR is drafted and signed; an unsigned default never blocks coding. Only the O-decisions below and the "critical unresolved choices" in the ADR file block work beyond an adapter/mock. Changing a default (not just ratifying it) requires its ADR first.

## Decisions requiring leadership or actual customer evidence
| Key | Decision to make | Accountable | Temporary operating rule |
|---|---|---|---|
| O-001 | Paid tier names, limits, and final prices | Business + executives | Published $49/$149/$399 are hypotheses, not offers |
| O-002 | Pilot cohort, first 5 target agencies and binding feature commitments | Business | Use documented first-wedge workflows |
| O-003 | Data retention/deletion/legal terms | Executive + security | Working defaults in D-009; no production customer uploads until the legal review is done |
| O-004 | Cloud/provider/region, backup SLO and budget | Tech lead + executive | **Partly decided (D-001):** Railway, US East. Backup SLO and budget still open. |
| O-005 | Authentication supplier and enterprise SSO pricing | E1 + executive | **Supplier decided (D-007):** Auth0. Enterprise SSO pricing still open |
| O-006 | External data/AI processing terms and approved model providers | Executive + security | **Provider decided (D-002):** OpenAI. Working defaults in D-008; legal review still open; synthetic or explicitly approved sanitized test data only until it is done |
| O-007 | Supported file sizes and CRM parity line | Product + E2/E3 | Limits configurable; never advertise numeric limits without test. Dev defaults in [local bootstrap](engineering/local-development-bootstrap.md) are engineering placeholders, not product limits |
| O-008 | Second vertical investment | Executive | Defer until marketing wedge demonstrates adoption |

## Recorded owner decisions
Decided by the repository owner on 2026-11-09. Each narrows an O-decision; what is not listed stays open.

| Key | Decision | Scope and conditions | Revisit trigger |
|---|---|---|---|
| D-001 | Railway is the cloud platform; region US East | Staging and pilot hosting: Railway Postgres (PG16+), containerized web/api/import-worker services per ADR-009. Object storage per ADR-007. Backup SLO, budget and production readiness (HA, PITR) remain open under O-004 | Restore drill fails; HA/PITR insufficient for production customer data; EU pilot needs residency |
| D-002 | OpenAI is the model provider | Behind the provider-neutral adapter (ADR-008); model ID via `MODEL_NAME`, never hardcoded. Initial model `gpt-6-luna`, the budget tier (verified with JSON-schema structured output 2026-11-09; switched from `gpt-6.1-sol` on cost); adapter cap `MODEL_DAILY_BUDGET=3` USD/day plus a dashboard spend limit. Dev/staging key only. Only synthetic or explicitly approved sanitized data reaches it until O-006 processing/retention terms are approved | Terms review fails; cost or quality evidence; customer requires BYOK/other provider |
| D-004 | Orchestrator (Claude) may use the Railway CLI to create projects/services and deploy | Authorized by the owner 2026-11-09. Staging only, US East, synthetic data; first deploy still waits for D-003; each deploy and any paid resource is announced in the session. No production deploy | Owner revokes; production planning starts |
| D-005 | Orchestrator may deploy to Railway to verify each milestone (logs, startup, model key) | Authorized by the owner 2026-11-09. Services run with no public domain (private networking only) because the login provider is still the local mock issuer; checks use `railway logs`. Synthetic data only. At most one live model call per milestone. Hotfix any deploy or key failure before moving on | Owner revokes; D-003 decided (then public staging with real OIDC) |
| D-006 | Demo workspace with generated mock data after M5 | Synthetic agency data (reserved example domains) for demos only; generated by a seed script, never customer data | Owner revokes |
| D-003 | OIDC supplier deferred | Phases 0–1 use the local OIDC test issuer; code stays provider-neutral (ADR-005). Must be chosen before the first staging deploy | Staging deploy scheduled |
| D-007 | Auth0 is the OIDC supplier (narrows O-005, replaces D-003 deferral) | Decided by the owner 2026-11-10. Standard OpenID Connect only (authorization code with PKCE, JWKS, one audience), so the choice stays configuration: `OIDC_ISSUER`, `OIDC_JWKS_URI`, `OIDC_AUDIENCE`, `NEXT_PUBLIC_OIDC_*`. Staging stays private until the owner creates the Auth0 tenant and supplies its issuer, client id and audience; enterprise SSO (SAML) pricing stays open | Auth0 free-tier limits or cost; customer needs a different supplier |
| D-008 | Minimum AI data terms (narrows O-006) | Decided by the owner 2026-11-10 as working defaults for the pilot: accept OpenAI API terms and data processing agreement and request zero data retention; send only the fields a question needs, never the raw uploaded file; per-workspace AI off switch; a workspace using its own key confirms in the app that its own provider terms apply. Legal review of the terms is still open | Terms review fails; customer requires another provider |
| D-009 | Retention defaults (narrows O-003) | Decided by the owner 2026-11-10 as working defaults for the pilot: uploaded files deleted after 30 days; records kept until the workspace is deleted, then removed within 30 days; audit log kept 1 year; export always available. Legal review is still open | Legal review; customer contract terms |
| D-010 | M11 grows to a governed, connected, one-click product (widens P-004, lifts parts of the TEAM-START-HERE non-MVP list) | Decided by the owner 2026-11-10 after reading the efficiencysprint.com product pages. In scope, in four waves: 11a members, roles, invitations, workspace deletion, retention, Auth0 readiness; 11b governed AI workforce (typed write plans, approval queue, delegation limits, action log) and a live management view; 11c read-only live connectors (HubSpot, Pipedrive) feeding the existing staged import, and a deterministic readiness diagnostic; 11d one-click setup (auto-approve only above a confidence threshold, everything else surfaced, whole setup undoable) and playbooks (reusable checklists, small starter library). Conditions that stay: AI proposes and compiled code validates and executes (P-005); no model-written SQL; no destructive agent steps (archive and delete stay human); no autonomous email sending; connectors read-only; synthetic data for all tests; no claim of vendor support until verified against the real vendor with owner-registered credentials; no public deploy until Auth0 is configured (D-007) | Owner revokes; legal review (D-008, D-009) rejects a data flow; a connector cannot be verified against the real vendor |

## Issue escalation
Technical decision that doesn't alter customer promise/privacy/cost: owner drafts ADR and team lead signs. Customer-facing pricing, product commitment or data rights: business/executive signoff. Tenant exposure, unauthorized agent action or data integrity risk: security veto. Every ADR records owner, decision date and consequences; PR links decision ID.

## No claim inflation
No “AI automatically understands anything,” “migration is lossless,” “predicts revenue,” “beats competitors,” “compliant/certified,” or “supports integrations” claim without scope, test evidence and dated verification.