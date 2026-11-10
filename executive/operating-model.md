# Executive operating model

**Status: proposed.**

## Cadence
Weekly product/engineering review: shipped acceptance criteria, blocking risks, migration accuracy, incident trends. Biweekly customer review: interviews, pilot activation, churn signals, willingness to pay. Monthly executive gate: scope, budget, staffing, security, commercial evidence. Quarterly strategic review: product boundaries and expansion decisions.

## Decision register
Every decision records ID, owner, date, alternatives, evidence, expected outcome, reversible/irreversible status and review trigger. Do not confuse a design target with measured performance.

## Risk register starter
- Incorrect inferred mappings → preview, provenance, confidence and explicit review.
- Cross-tenant leakage → mandatory tenant-scoped queries, adversarial tests and audit logs.
- Agent misexecution → typed capabilities, authorization, dry-run and approval gates.
- Unreliable forecasts → backtesting, uncertainty intervals and abstention on insufficient data.
- Scope expansion → phase gates and single end-to-end slice first.
- Data resale/privacy → purpose-bound consent, aggregation thresholds, legal review and opt-out/deletion support.

## Initial team lanes (five engineers)
E1 platform/data and authorization; E2 migration/compiler; E3 CRM frontend/UX; E4 API/agent execution; E5 infrastructure/quality/observability. Assign a rotating integration owner and require cross-review for security-sensitive changes. This is an illustrative staffing model, not a hiring commitment.

## Release authority
Release requires passing engineering gates, security signoff, documented known limitations, rollback plan, and business approval of customer-facing claims.
