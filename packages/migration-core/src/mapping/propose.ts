import type {
  ImportTargetType,
  MappingField,
  MappingIr,
  MappingRelationship,
  TransformName,
  Uuid,
} from '@bc/contracts';

import { normalizeHeader } from '../detect.ts';
import type { DetectedSource, ImportProfile, ProfileTable } from '../types.ts';

// Deterministic column-name to target-property synonyms, on normalized names
// (lowercase, non-alphanumerics stripped). companyid applies only to the
// company type, matching the fixture contract.
const SYNONYMS: Readonly<Record<string, string>> = {
  fullname: 'name',
  emailaddress: 'email',
  id: 'externalid',
  stage: 'lifecyclestage',
};

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function schemaProperties(schema: Record<string, unknown>): string[] {
  const props = schema.properties;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return [];
  return Object.keys(props as Record<string, unknown>);
}

function schemaRequired(schema: Record<string, unknown>): string[] {
  const required = schema.required;
  return Array.isArray(required) ? required.filter((r): r is string => typeof r === 'string') : [];
}

function transformForTarget(target: string): MappingField['transform'] {
  if (target === 'email') return 'trim_lower';
  if (target === 'name') return 'trim';
  return 'identity';
}

function matchProperty(columnNorm: string, propNorm: string, typeKey: string): boolean {
  if (columnNorm === propNorm) return true;
  if (SYNONYMS[columnNorm] === propNorm) return true;
  if (typeKey === 'company' && columnNorm === 'companyid' && propNorm === 'externalid') return true;
  return false;
}

// relationTypeKeys is a flat key list; match on normalized underscore parts so
// contact + company finds contact_company without a registry lookup.
function pickRelationType(
  sourceTypeKey: string,
  targetTypeKey: string,
  relationTypeKeys: string[],
): string | null {
  const sourceNorm = normalizeName(sourceTypeKey);
  const targetNorm = normalizeName(targetTypeKey);
  const matches = relationTypeKeys.filter((key) => {
    const parts = key.split('_').map(normalizeName).filter((p) => p.length > 0);
    return parts.includes(sourceNorm) && parts.includes(targetNorm);
  });
  if (matches.length === 1) return matches[0]!;
  const exact = [`${sourceNorm}_${targetNorm}`, `${targetNorm}_${sourceNorm}`].find((k) =>
    relationTypeKeys.includes(k),
  );
  return exact ?? null;
}

interface TableProposal {
  targetType: ImportTargetType;
  fields: MappingField[];
  matchedRequired: number;
  matchedTotal: number;
  /** Preset proposals carry their contract key and never add relationships. */
  presetKey?: string[];
}

function proposeForTable(
  table: ProfileTable,
  targetTypes: ImportTargetType[],
): TableProposal | null {
  const columns = table.columns.map((c) => c.name);
  const columnNorms = columns.map(normalizeName);
  let best: TableProposal | null = null;

  for (const targetType of targetTypes) {
    if (targetType.status !== 'published') continue;
    const properties = schemaProperties(targetType.schema_json);
    const propNorms = new Map(properties.map((p) => [p, normalizeName(p)]));
    const takenProps = new Set<string>();
    const fields: MappingField[] = [];

    // Greedy in source column order: first confident property wins.
    for (let i = 0; i < columns.length; i += 1) {
      const column = columns[i]!;
      const columnNorm = columnNorms[i]!;
      for (const prop of properties) {
        if (takenProps.has(prop)) continue;
        if (!matchProperty(columnNorm, propNorms.get(prop)!, targetType.key)) continue;
        takenProps.add(prop);
        fields.push({ source: column, target: prop, transform: transformForTarget(prop) });
        break;
      }
    }

    const mappedTargets = new Set(fields.map((f) => f.target));
    const required = schemaRequired(targetType.schema_json);
    const matchedRequired = required.filter((r) => mappedTargets.has(r)).length;
    if (matchedRequired !== required.length) continue;

    const proposal: TableProposal = {
      targetType,
      fields,
      matchedRequired,
      matchedTotal: fields.length,
    };
    if (
      best === null ||
      proposal.matchedRequired > best.matchedRequired ||
      (proposal.matchedRequired === best.matchedRequired &&
        proposal.matchedTotal > best.matchedTotal)
    ) {
      best = proposal;
    }
  }
  return best;
}

// A relation candidate names source columns on both sides. The lookup field is
// the target type property that the target table's own proposal maps the
// candidate column to; without that proposal the relationship is dropped.
function proposeRelationships(
  table: ProfileTable,
  proposal: TableProposal,
  proposalsByTable: ReadonlyMap<string, TableProposal>,
  relationTypeKeys: string[],
): MappingRelationship[] {
  const relationships: MappingRelationship[] = [];
  for (const rel of table.relation_candidates) {
    const targetProposal = proposalsByTable.get(rel.target_table);
    if (targetProposal === undefined) continue;
    const lookupField = targetProposal.fields.find((f) => f.source === rel.target_column)?.target;
    if (lookupField === undefined) continue;
    const relationType = pickRelationType(proposal.targetType.key, targetProposal.targetType.key, relationTypeKeys);
    if (relationType === null) continue;
    relationships.push({
      source_field: rel.source_column,
      target_type: targetProposal.targetType.key,
      lookup_field: lookupField,
      relation_type: relationType,
      on_missing: 'quarantine',
    });
  }
  return relationships;
}

// ---------------------------------------------------------------- presets
// Fixed mappings for detected HubSpot and Pipedrive exports (contract m10
// section 8). Source columns are matched on normalized header names and only
// columns present in the table produce fields. Presets never add relationships.

type ColumnLookup = (normalized: string) => string | undefined;

function columnLookup(columns: string[]): ColumnLookup {
  const byNormalized = new Map<string, string>();
  for (const name of columns) {
    const normalized = normalizeHeader(name);
    if (!byNormalized.has(normalized)) byNormalized.set(normalized, name);
  }
  return (normalized) => byNormalized.get(normalized);
}

function presetField(
  find: ColumnLookup,
  source: string,
  target: string,
  transform: TransformName,
  args?: Record<string, unknown>,
): MappingField | null {
  const actual = find(source);
  if (actual === undefined) return null;
  const field: MappingField = { source: actual, target, transform };
  if (args !== undefined) field.args = args;
  return field;
}

function presetFields(
  detected: DetectedSource,
  find: ColumnLookup,
): { fields: MappingField[]; key: string[] } | null {
  const fields: MappingField[] = [];
  const push = (field: MappingField | null): void => {
    if (field !== null) fields.push(field);
  };
  const mapped = (): Set<string> => new Set(fields.map((f) => f.target));

  if (detected.system === 'hubspot' && detected.object === 'contacts') {
    push(presetField(find, 'record id', 'external_id', 'identity'));
    const first = find('first name');
    const last = find('last name');
    if (first !== undefined && last !== undefined) {
      fields.push({
        source: first,
        target: 'name',
        transform: 'concat',
        args: { sources: [first, last], separator: ' ' },
      });
    } else {
      const only = first ?? last;
      if (only !== undefined) fields.push({ source: only, target: 'name', transform: 'trim' });
    }
    push(presetField(find, 'email', 'email', 'trim_lower'));
    push(presetField(find, 'phone number', 'phone', 'identity'));
    push(presetField(find, 'lifecycle stage', 'lifecycle_stage', 'identity'));
    const origin = find('original source') ?? find('original traffic source');
    if (origin !== undefined) fields.push({ source: origin, target: 'source', transform: 'identity' });
    const targets = mapped();
    const key = targets.has('external_id') ? ['external_id'] : targets.has('email') ? ['email'] : [];
    return { fields, key };
  }

  if (detected.system === 'hubspot' && detected.object === 'companies') {
    push(presetField(find, 'record id', 'external_id', 'identity'));
    push(presetField(find, 'company name', 'name', 'trim'));
    push(presetField(find, 'company domain name', 'domain', 'trim_lower'));
    push(presetField(find, 'industry', 'industry', 'identity'));
    const targets = mapped();
    const key = targets.has('external_id') ? ['external_id'] : targets.has('domain') ? ['domain'] : [];
    return { fields, key };
  }

  if (detected.system === 'hubspot' && detected.object === 'deals') {
    push(presetField(find, 'record id', 'external_id', 'identity'));
    push(presetField(find, 'deal name', 'title', 'identity'));
    push(presetField(find, 'deal stage', 'stage', 'identity'));
    const currency = presetField(find, 'currency', 'currency', 'identity');
    push(currency);
    const amount = find('amount');
    if (amount !== undefined && currency !== null) {
      fields.push({
        source: amount,
        target: 'amount_minor',
        transform: 'parse_decimal_minor_units',
        args: { currency_field: currency.source },
      });
    }
    push(presetField(find, 'close date', 'expected_close', 'parse_iso_date'));
    const targets = mapped();
    return { fields, key: targets.has('external_id') ? ['external_id'] : [] };
  }

  if (detected.system === 'pipedrive' && detected.object === 'persons') {
    push(presetField(find, 'person - id', 'external_id', 'identity'));
    const name = find('person - name') ?? find('name');
    if (name !== undefined) fields.push({ source: name, target: 'name', transform: 'trim' });
    const email = find('person - email') ?? find('email');
    if (email !== undefined) fields.push({ source: email, target: 'email', transform: 'trim_lower' });
    push(presetField(find, 'person - phone', 'phone', 'identity'));
    const targets = mapped();
    const key = targets.has('external_id') ? ['external_id'] : targets.has('email') ? ['email'] : [];
    return { fields, key };
  }

  if (detected.system === 'pipedrive' && detected.object === 'organizations') {
    push(presetField(find, 'organization - name', 'name', 'trim'));
    push(presetField(find, 'organization - id', 'external_id', 'identity'));
    const targets = mapped();
    const key = targets.has('external_id') ? ['external_id'] : targets.has('domain') ? ['domain'] : [];
    return { fields, key };
  }

  if (detected.system === 'pipedrive' && detected.object === 'deals') {
    push(presetField(find, 'deal - id', 'external_id', 'identity'));
    push(presetField(find, 'deal - title', 'title', 'identity'));
    const currency = presetField(find, 'deal - currency', 'currency', 'identity');
    push(currency);
    const value = find('deal - value');
    if (value !== undefined && currency !== null) {
      fields.push({
        source: value,
        target: 'amount_minor',
        transform: 'parse_decimal_minor_units',
        args: { currency_field: currency.source },
      });
    }
    push(presetField(find, 'deal - stage', 'stage', 'identity'));
    push(presetField(find, 'deal - expected close date', 'expected_close', 'parse_iso_date'));
    const targets = mapped();
    return { fields, key: targets.has('external_id') ? ['external_id'] : [] };
  }

  return null;
}

const PRESET_TARGET_KEYS: Readonly<Record<string, string>> = {
  'hubspot:contacts': 'contact',
  'hubspot:companies': 'company',
  'hubspot:deals': 'deal',
  'pipedrive:persons': 'contact',
  'pipedrive:organizations': 'company',
  'pipedrive:deals': 'deal',
};

function presetProposal(table: ProfileTable, targetTypes: ImportTargetType[]): TableProposal | null {
  const detected = table.detected_source;
  if (detected === undefined) return null;
  const targetKey = PRESET_TARGET_KEYS[`${detected.system}:${detected.object}`];
  if (targetKey === undefined) return null;
  const targetType = targetTypes.find((t) => t.key === targetKey && t.status === 'published');
  if (targetType === undefined) return null;
  const built = presetFields(detected, columnLookup(table.columns.map((c) => c.name)));
  if (built === null || built.fields.length === 0) return null;
  const mappedTargets = new Set(built.fields.map((f) => f.target));
  const required = schemaRequired(targetType.schema_json);
  return {
    targetType,
    fields: built.fields,
    matchedRequired: required.filter((r) => mappedTargets.has(r)).length,
    matchedTotal: built.fields.length,
    presetKey: built.key,
  };
}

export function proposeMapping(input: {
  artifactId: Uuid;
  profile: ImportProfile;
  targetTypes: ImportTargetType[];
  relationTypeKeys: string[];
}): MappingIr | null {
  // First pass: best type proposal per table, needed both for scoring and for
  // resolving relation lookup fields across tables. A detected HubSpot or
  // Pipedrive export uses its fixed preset instead of name matching.
  const proposals = new Map<string, TableProposal>();
  for (const table of input.profile.tables) {
    const proposal = presetProposal(table, input.targetTypes) ?? proposeForTable(table, input.targetTypes);
    if (proposal !== null) proposals.set(table.key, proposal);
  }

  let best: { matchedRequired: number; matchedTotal: number; ir: MappingIr } | null = null;
  for (const table of input.profile.tables) {
    const proposal = proposals.get(table.key);
    if (proposal === undefined) continue;

    const mappedTargets = new Set(proposal.fields.map((f) => f.target));
    const key =
      proposal.presetKey ??
      (mappedTargets.has('email')
        ? ['email']
        : mappedTargets.has('external_id')
          ? ['external_id']
          : []);

    const relationships =
      proposal.presetKey !== undefined
        ? []
        : proposeRelationships(
            table,
            proposal,
            proposals,
            input.relationTypeKeys,
          );

    const ir: MappingIr = {
      version: '1',
      source: { artifact_id: input.artifactId, table: table.key },
      target_type: proposal.targetType.key,
      target_type_version: proposal.targetType.version,
      key,
      fields: proposal.fields,
      relationships,
      on_duplicate: 'review',
      unmatched_relation: 'quarantine',
    };

    if (
      best === null ||
      proposal.matchedRequired > best.matchedRequired ||
      (proposal.matchedRequired === best.matchedRequired && proposal.matchedTotal > best.matchedTotal)
    ) {
      best = {
        matchedRequired: proposal.matchedRequired,
        matchedTotal: proposal.matchedTotal,
        ir,
      };
    }
  }
  return best?.ir ?? null;
}
