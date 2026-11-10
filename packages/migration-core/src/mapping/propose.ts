import type {
  ImportTargetType,
  MappingField,
  MappingIr,
  MappingRelationship,
  Uuid,
} from '@bc/contracts';

import type { ImportProfile, ProfileTable } from '../types.ts';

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

export function proposeMapping(input: {
  artifactId: Uuid;
  profile: ImportProfile;
  targetTypes: ImportTargetType[];
  relationTypeKeys: string[];
}): MappingIr | null {
  // First pass: best type proposal per table, needed both for scoring and for
  // resolving relation lookup fields across tables.
  const proposals = new Map<string, TableProposal>();
  for (const table of input.profile.tables) {
    const proposal = proposeForTable(table, input.targetTypes);
    if (proposal !== null) proposals.set(table.key, proposal);
  }

  let best: { matchedRequired: number; matchedTotal: number; ir: MappingIr } | null = null;
  for (const table of input.profile.tables) {
    const proposal = proposals.get(table.key);
    if (proposal === undefined) continue;

    const mappedTargets = new Set(proposal.fields.map((f) => f.target));
    const key = mappedTargets.has('email')
      ? ['email']
      : mappedTargets.has('external_id')
        ? ['external_id']
        : [];

    const relationships = proposeRelationships(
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
