# Frontend architecture and screen-by-screen implementation

Status: proposed. Owner E3. Depends on contracts and design-system ADR.

## Structure
apps/web/app/(auth)/login, app/(workspace)/onboarding, contacts, companies, leads, deals, campaigns, segments, imports/[id], settings; features/{imports,records,pipeline,campaigns,segments,assistant}; components/{layout,forms,feedback,table}; packages/ui/{tokens,primitives}. Next.js App Router, TypeScript strict, TanStack Query for server state, React Hook Form + Zod for forms, accessible primitives; generated SDK from OpenAPI. No direct SQL or hidden client-side authorization assumptions.

## Design principles
Progressive disclosure, not feature removal. Every action has explicit loading, empty, success, validation, permission-denied and recovery states. Keyboard and screen reader navigation mandatory. Visual clarity prioritized for nontechnical users; avoid making schema vocabulary a prerequisite for onboarding.

## Import wizard states
1 Choose: demo, blank or import. 2 Upload: drag/drop + file picker; show size, supported formats, progress and errors. 3 Inspect: inferred entities, columns, keys, relationship candidates with confidence and evidence. 4 Map: source and target side by side; unresolved fields highlighted; manual override. 5 Validate: expected counts, duplicates, rejected rows, missing references, warnings; export report. 6 Approve: user sees irreversible effects and explicit approval button. 7 Run: persisted progress polling/backoff, retry/resume. 8 Reconcile: imported/quarantined/skipped counts, links to resulting records. A refresh at any step restores server-side state.

## Records screen
Server-paginated table, column visibility, sort/filter AST, saved views, row detail, create/edit/archive. Bulk actions show affected count and permission preflight. Search is debounced and cancellable. URL encodes view/filter state without sensitive data. 409 conflicts show before/after and let user retry.

## Pipeline
Kanban for small result sets and accessible list alternative. Stage drag uses optimistic state with versioned PATCH; rollback on 409 or failure. Keyboard stage movement available. Financial amounts stored as integer minor units, formatted by locale.

## Dashboard
Each metric shows definition, date range, timezone, freshness and drilldown. Unavailable attribution displays 'not enough data' rather than fabricated ROI. Loading skeletons are not indefinitely displayed on errors.

## Accessibility and test matrix
WCAG 2.2 AA target: focus visibility, keyboard-only operations, labels, errors associated with inputs, sufficient contrast, reduced motion, responsive 320px+, accessible dialogs, table headers. Playwright journeys: empty workspace, valid import, ambiguous mapping, interrupted import, permission denied, concurrent edit, large paginated records, screen reader smoke. Use visual snapshots with approved baselines; test behavior separately from pixels.

## Exit gate
A nontechnical pilot user can import a supported sample, inspect errors, find a contact, create a lead and move a deal without engineering help. Record time and assistance objectively.
