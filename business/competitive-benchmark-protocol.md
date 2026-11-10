# Competitor research and benchmark protocol

**Purpose:** test whether Business Core truly beats current alternatives on adoption and migration; do not manufacture a comparison table with invented scores.

## Competitor set
- Twenty: open-source/customizable CRM and developer ecosystem.
- Relaticle: AI/agent-oriented CRM direction.
- Erxes: modular sales/marketing operations.
- Frappe CRM: extensible metadata-driven stack.
- Attio: flexible relationship modeling and workflows.
- HubSpot / HighLevel: mature marketing CRM breadth.
- Salesforce / Zoho: established enterprise/broad CRM functionality.

Verify current features, pricing and product names from dated primary sources before public comparison. A feature marked “not measured” must not be treated as absent.

## Identical test setup
Select consented synthetic dataset representative of agency export: contacts, companies, leads/deals, campaigns/activities, ambiguous key, malformed date, duplicate person, orphan relation. Keep original data bundle, SHA256, fixture generator version and rubric constant. Establish equivalent initial account state and record necessary manual configuration. Distinguish native import capabilities, third-party import tools, and bespoke manual cleanup.

## Measured criteria
| Criterion | Measurement |
|---|---|
| Time to usable workspace | elapsed minutes from first upload to completing task B |
| Mapping effort | clicks/changes, manual field definitions, interventions |
| Data fidelity | retained and correct rows, fields and relationships; count rejected |
| Error transparency | can user find and fix each expected problem? |
| CRM feature coverage | five pilot tasks pass/fail with limitations |
| Permissions and portability | tenant roles, export and source traceability tests |
| Support and operating cost | hours, monthly cost at same usage |
| User experience | unassisted tasks passed, time, qualitative notes |

## Decision rule
Business Core wins on the wedge only if pilot users can reach a *correct usable CRM* with demonstrably less human effort without losing essential functions. A 100% record count does not prove semantic correctness; spot-check mapped data and relations. Use median, range and cohort size rather than cherry-picked best run.

## Artifact layout for research
Each benchmark run: benchmark-id, date, competitor version/plan, fixture hash, operator, environment, outcome-by-task, reconciliation evidence, time logs, screenshots and limitations. Public report includes methodology and failure cases.

## Strategic interpretation
If an incumbent matches migration but far exceeds CRM features, differentiation shifts to schema semantics, portability and agent readiness. If migration advantage is unproven, revise the wedge before scaling. Avoid using competitor names as unsupported marketing claims.