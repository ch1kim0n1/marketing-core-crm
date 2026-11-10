# Security and trust model — explicit threat scenarios

Status: required design baseline; owner E1 + E5 + security reviewer. Security gate blocks external customer data until validated.

## Assets and trust boundaries
Assets: uploaded source files, structured records, relationship graph, credentials, role grants, mapping approvals, agent plans and audit logs. Boundaries:
1. Internet browser → authenticated API (all input untrusted).
2. API → tenant-bound DB transaction (no unscoped queries).
3. File storage quarantine → parser/profiler → staging (files hostile).
4. Imported business text → LLM inference (text is data, never instructions).
5. LLM plan → deterministic authorized executor (model has no credentials and no direct SQL/network access).
6. Worker → DB/object store (service scopes and job ownership verified).

## Threats, controls and tests
| Threat | Control | Validation |
|---|---|---|
| IDOR/cross-tenant reads | authenticated membership + composite FK + transaction-scoped RLS + application authz | two-tenant integration suite |
| Tenant context spoofing | tenant resolved server-side, RLS `SET LOCAL` only in transaction, deny missing context | inject fake tenant body/header |
| Import malware/zip bomb | size/decompression caps, content sniffing, quarantine, scan policy, streaming limits | F07 and hostile fuzz files |
| CSV formula injection | escape dangerous leading chars on *exports*, never evaluate formulas during imports | F06 round-trip |
| SQL/NoSQL injection | typed queries and validated AST, no raw user SQL | filter fuzz tests |
| Unsafe schema inference | immutable proposal, compiled allowlisted transforms, hash-bound approval | change mapping after approval |
| Prompt injection | separate system instructions from source text, model context redaction, typed capability gate, reauthorization | F13, malicious tool output |
| Unauthorized AI write | no arbitrary tools, per-step permission, dry-run preview, explicit approval for risky effects | revoke role mid-execution |
| Replay/duplicate effects | idempotency ledger, unique source row identity, outbox/worker dedupe | crash after commit before ack |
| Stale approvals/TOCTOU | bind actor, tenant, plan/mapping hash, object versions, expiry; check on execution | stale plan and concurrent update |
| Data exfiltration via logs/models | privacy labels, least data to model, secret redaction, allowlisted provider endpoints | log snapshot and canary tests |
| Audit tampering | append-only access path, separated retention, hashed before/after, audit of admins | permission and deletion tests |
| Operational loss | PITR, restore drill, worker checkpoints, reconciliation | injected crash/restore test |

Workspace discovery security: only a distinct narrowly privileged AuthResolver role may query auth_private.workspace_directory; it cannot read business tables. A directory match is not enough: the API rechecks live membership and tenant status under tenant RLS. See [workspace resolution](workspace-bootstrap-and-identity-resolution.md).

## Sensitive data handling
Classify public/internal/confidential/restricted. Email, phone, client notes and imported attachments default confidential. Disable model upload of raw restricted fields unless customer-approved policy permits; do not train shared models on tenants by default. PII should not appear in tracing fields. Define retention and erasure including raw artifacts, staging, derivatives, backups and logs; document unavoidable backup expiration windows in customer policy.

## RBAC/ABAC
Start workspace roles: owner, admin, marketer, salesperson, viewer. Roles map to explicit grants. Example: viewer read-only; marketer manages campaign/segment but cannot manage workspace security; salesperson can edit assigned leads/deals; admin manages team, imports and schemas; owner manages billing and dangerous data operations. Field/record scope filters are server enforced. Final grants must be integration-tested and approved before pilot. Enterprise custom ABAC later.

## Agent approval policy
Read-only search: no approval if authorized. Create/update one low-risk record: default preview+user confirmation in phase 3. Bulk edits, deletion, external communications, data exports, permission changes, financial effects: explicit strong approval, subject to policy; permission changes may be disallowed entirely from agents in early phases. Manual UI actions still enforce permissions and concurrency.

## Incident playbook
Detect → restrict affected credentials/tenant capabilities → preserve immutable logs/trace IDs → establish scope → restore integrity → notify affected stakeholders according to approved policy → analyze root cause → add regression. A cross-tenant leak or unauthorized destructive action is always a release blocker.

## Security launch checklist
[ ] Documented DFD and data inventory.
[ ] Threat table controls automated where possible.
[ ] External dependencies scanned and patched.
[ ] Multi-tenant penetration tests, RLS tests and malicious import suite.
[ ] Secrets manager, encryption and key rotation tested.
[ ] Approved vendor/data processing and privacy/retention policies.
[ ] Backup restore and incident drill passed.
[ ] Named incident owner and on-call escalation recorded.