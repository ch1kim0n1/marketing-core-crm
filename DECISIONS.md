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
| Key | Default | Owner | Revisit trigger |
|---|---|---|---|
| E-001 | pnpm + Turborepo TypeScript monorepo | Tech lead | material tooling incompatibility |
| E-002 | Next.js + React + Tailwind + accessible primitives | E3 | proven severe UX/performance issue |
| E-003 | Fastify + Zod + generated OpenAPI/TS SDK | E4 | team capability or contract tooling gap |
| E-004 | PostgreSQL + JSONB + explicit SQL migrations + tenant RLS | E1 | performance evidence or compliance |
| E-005 | PostgreSQL-backed durable import jobs before distributed orchestrator | E2/E5 | observed queue/workflow bottleneck |
| E-006 | S3-compatible object storage, immutable artifact checksum | E5 | infrastructure decision |
| E-007 | OIDC-compliant identity; provider-swappable adapter; local test issuer | E1/E5 | enterprise identity requirements |
| E-008 | Python only where ML/statistics benefits; Rust only measured hotspots | E4 | confirmed performance ceiling |
| E-009 | OpenTelemetry + GitHub Actions + Compose locally; containers for delivery | E5 | production environment selection |
| E-010 | Graph is typed PostgreSQL edges initially, not Neo4j by default | E1 | measured graph bottleneck |
| E-011 | At-least-once jobs and events, transactional outbox/idempotency | E2/E5 | workflow requirement change |

## Decisions requiring leadership or actual customer evidence
| Key | Decision to make | Accountable | Temporary operating rule |
|---|---|---|---|
| O-001 | Paid tier names, limits, and final prices | Business + executives | Published $49/$149/$399 are hypotheses, not offers |
| O-002 | Pilot cohort, first 5 target agencies and binding feature commitments | Business | Use documented first-wedge workflows |
| O-003 | Data retention/deletion/legal terms | Executive + security | No production customer uploads until policy approved |
| O-004 | Cloud/provider/region, backup SLO and budget | Tech lead + executive | Local/staging provider-neutral interfaces |
| O-005 | Authentication supplier and enterprise SSO pricing | E1 + executive | Standards-compliant OIDC boundary |
| O-006 | External data/AI processing terms and approved model providers | Executive + security | Synthetic or explicitly approved sanitized test data only |
| O-007 | Supported file sizes and CRM parity line | Product + E2/E3 | Limits configurable; never advertise numeric limits without test |
| O-008 | Second vertical investment | Executive | Defer until marketing wedge demonstrates adoption |

## Issue escalation
Technical decision that doesn't alter customer promise/privacy/cost: owner drafts ADR and team lead signs. Customer-facing pricing, product commitment or data rights: business/executive signoff. Tenant exposure, unauthorized agent action or data integrity risk: security veto. Every ADR records owner, decision date and consequences; PR links decision ID.

## No claim inflation
No “AI automatically understands anything,” “migration is lossless,” “predicts revenue,” “beats competitors,” “compliant/certified,” or “supports integrations” claim without scope, test evidence and dated verification.