# Semantic ontology and predictive intelligence

Status: proposed | Owner: E1 semantic layer, E4 read APIs, ML engineer later | Phases: 1 metadata, 3 graph, 4 prediction

## Semantic catalog
Store versioned definitions for object types, field semantics, relation types, lineage, capability bindings, units, privacy labels and source provenance. A definition has tenant scope, stable key, schema version, owner, effective dates and deprecation status. Mapping compiler, CRM views and agent tools reference the same catalog IDs; no duplicated definitions.

## Relational graph
Use PostgreSQL object_relations and relation_types initially. Query with bounded traversal depth, tenant-filtered recursive CTEs and index by source/target; reject unbounded graph expansion. Expose GET /v1/ontology/types, GET /v1/ontology/relations?object_id=, POST /v1/ontology/query with validated traversal AST (not SQL). Include edge provenance and timestamps. Implement cardinality checks at write time.

## Analytics
Metrics must specify numerator, denominator, aggregation window, timezone, filters, attribution method and source coverage. Example lead conversion rate = leads entering qualified stage / eligible leads created in period; define cohort boundaries and exclude incomplete observations explicitly. Dashboards display missingness and stale data indicators.

## Forecasting
Start with deterministic baselines (seasonal naive, moving average), then compare statistical models. Time-split backtesting; no random train/test split for temporal data. Report MAE, MASE or WAPE as appropriate, prediction interval coverage, calibration and data volume. Abstain if history insufficient or distribution shift invalidates model. Do not imply causation from observational correlations.

## Scenarios
A scenario is an explicit parameter change, e.g. spend +10%, with assumptions, modeled dependencies and confidence. Show baseline and counterfactual ranges, sensitivity to assumptions, and label outputs as modeled—not guaranteed revenue. Never let an LLM fabricate numeric results.

## Privacy
Cross-tenant benchmarking disabled by default. Requires lawful purpose, explicit appropriate permissions, minimum aggregation cohort sizes, suppression of identifying slices, deletion/opt-out process and privacy review. No tenant data is used to train shared models by default.

## Tests and gate
Ontology version migrations, invalid relation cardinality, cross-tenant graph traversal, cyclic relationships, ambiguous metric definitions, missing data, time leakage, forecast baseline comparison and uncertainty calibration. Phase 4 release requires model card, backtest dataset version, monitoring thresholds and defined rollback to baseline.
