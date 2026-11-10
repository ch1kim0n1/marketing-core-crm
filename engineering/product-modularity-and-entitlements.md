# Product modularity, packages and commercial entitlements

Status: proposed architecture. Owners E1/E4, product/business for entitlements and pricing.

## Design requirement
The CRM must run on Business Core, but the Universal Data Platform, Migration Engine and Ontology/Intelligence APIs must not require the CRM frontend. Four product families are independently useful and can become distinct SKUs; they share tenants, source lineage, semantic catalog, authorization, eventing and metering.

## Module dependencies
Core identity/authz + object/relations/semantic schema = platform kernel.
Migration requires kernel + source artifacts + compiler + import workers.
CRM requires kernel + CRM domain types + UI; migration is an optional onboarding path, not a runtime dependency for hand-entered records.
Intelligence requires kernel + semantic data/metrics; external read-only DB connectors and advanced modeling are post-MVP.
Agent runtime requires kernel + capability registry; clients can run UI or SDK operations with same policy rules.

## Feature flag vs entitlement vs permission
- **Feature flag:** rollout/control safety, may disable experimental features globally/tenant.
- **Entitlement:** contractual SKU/usage allowance, checked server-side (e.g. imports/month, number of workspaces, agent actions).
- **Permission:** whether this specific authenticated actor may perform action on this resource. An entitlement never grants permission; a permission never overrides product limits.
Store entitlements separately from roles and object records, version changes and audit enforcement. Usage meter must be idempotent and reconcile against source events.

## Proposed modules
\`data_core\`, \`migration\`, \`crm_contacts\`, \`crm_pipeline\`, \`crm_campaigns\`, \`agent_read\`, \`agent_write\`, \`ontology\`, \`forecasting\`, \`external_integrations\`. For initial pilot, enable only data core, migration, CRM essentials, read-only agent, and required admin/reporting. Proposed Starter/Agency/Growth tier mapping is commercial hypothesis, not a committed entitlement policy.

## Adding home services later
Define service jobs, appointments, technicians, work orders and customers as a vertical schema pack; avoid adding home-service columns to universal objects. Reuse import compiler, tenant policies and interface components. Build connectors to actual APIs only after permissions and customer demand are established.

## Adding standalone platform customers
Developer can create tenant object types via API, ingest export through migration endpoints, query authorized records and access semantic ontology without enabling CRM screens. Read-only APIs remain usable when advanced agents or predictive modules are disabled.

## Tests
Disable CRM entitlement while core object CRUD succeeds; revoke role while entitlement remains; exceed import quota and observe clear 429/402-equivalent policy response; retry metered action without double charging; switch workspace without leaking entitlements or objects; toggle risky agent feature off midexecution. Public pricing and invoice billing integration are phase-appropriate separate tasks.