import type { FastifyInstance } from 'fastify';

import { stableStringify } from '@bc/domain';
import {
  DomainError,
  type ObjectLineage,
  type ObjectRecord,
  type ObjectVersion,
  type Relation,
} from '@bc/contracts';

import { ApiHttpError, successEnvelope } from './envelope.ts';
import { runRead, tenantContext, type ApiDeps } from './routes.ts';
import type {
  ApiFieldChange,
  ApiGraphEdge,
  ApiGraphNode,
  ApiLineageField,
  ApiObjectGraph,
  ApiObjectHistory,
  ApiObjectHistoryEntry,
  ApiObjectLineage,
} from './types.ts';
import { uuidParam } from './validate.ts';

// GET /v1/objects/{id}/history, /lineage and /graph (contract v12 sections
// 1-3). The diff, lineage field and graph builders are pure functions so the
// rules are unit tested without a database.

const HISTORY_MAX_LIMIT = 200;
const HISTORY_DEFAULT_LIMIT = 50;
const GRAPH_MAX_NODES = 100;
const SOURCE_VALUE_MAX = 200;

function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function fieldChanges(
  newer: Record<string, unknown>,
  older: Record<string, unknown> | undefined,
): ApiFieldChange[] {
  const before = older ?? {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(newer)])].sort();
  const changes: ApiFieldChange[] = [];
  for (const field of fields) {
    const oldValue = before[field] ?? null;
    const newValue = newer[field] ?? null;
    if (deepEqual(oldValue, newValue)) continue;
    changes.push({ field, before: oldValue, after: newValue });
  }
  return changes;
}

// Entries are newest first. Each entry diffs its data against the next older
// stored version; archived and restored entries carry no field changes. The
// oldest stored entry diffs against an empty object, so a created or snapshot
// entry lists every field with before null.
export function buildHistoryEntries(
  versions: readonly ObjectVersion[],
): ApiObjectHistoryEntry[] {
  const sorted = [...versions].sort((a, b) => b.version - a.version);
  return sorted.map((version, index) => ({
    version: version.version,
    change: version.change,
    actor_id: version.actor_id,
    created_at: version.created_at,
    changes:
      version.change === 'archived' || version.change === 'restored'
        ? []
        : fieldChanges(version.data, sorted[index + 1]?.data),
  }));
}

// complete is true only when the oldest stored version is the created entry;
// it can be false when older versions were never recorded.
export function historyComplete(versions: readonly ObjectVersion[]): boolean {
  let oldest: ObjectVersion | undefined;
  for (const version of versions) {
    if (oldest === undefined || version.version < oldest.version) oldest = version;
  }
  return oldest?.change === 'created';
}

function parseHistoryLimit(raw: unknown): number {
  if (raw === undefined) return HISTORY_DEFAULT_LIMIT;
  const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > HISTORY_MAX_LIMIT) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid limit', [
      { path: 'limit', reason: 'must be an integer between 1 and 200' },
    ]);
  }
  return value;
}

function parseGraphDepth(raw: unknown): 1 | 2 {
  if (raw === undefined) return 1;
  const value = raw === '1' || raw === 1 ? 1 : raw === '2' || raw === 2 ? 2 : null;
  if (value === null) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid depth', [
      { path: 'depth', reason: 'must be 1 or 2' },
    ]);
  }
  return value;
}

function cutSourceValue(value: unknown): unknown {
  return typeof value === 'string' ? value.slice(0, SOURCE_VALUE_MAX) : value;
}

function sourceValueFor(
  sourceRow: Record<string, unknown>,
  sourceColumn: string | null,
  field: string,
): unknown {
  if (sourceColumn !== null && sourceColumn in sourceRow) {
    return cutSourceValue(sourceRow[sourceColumn]);
  }
  if (field in sourceRow) return cutSourceValue(sourceRow[field]);
  return null;
}

// One LineageField per field in the current data or in field_sources, sorted
// by name (contract v12 section 2).
export function buildLineageFields(
  currentData: Record<string, unknown>,
  lineage: ObjectLineage | null,
  versions: readonly ObjectVersion[],
): ApiLineageField[] {
  const fieldSources = lineage?.field_sources ?? {};
  const sourceRow = lineage?.source_row ?? {};
  const created = versions.find((version) => version.change === 'created');
  const importedData = created?.data ?? null;

  // Newest version where each field changed, scanning newest first.
  const lastChange = new Map<string, { at: string; by: string | null }>();
  const sorted = [...versions].sort((a, b) => b.version - a.version);
  for (let index = 0; index < sorted.length; index += 1) {
    const version = sorted[index];
    if (version === undefined) continue;
    const changes =
      version.change === 'archived' || version.change === 'restored'
        ? []
        : fieldChanges(version.data, sorted[index + 1]?.data);
    for (const change of changes) {
      if (!lastChange.has(change.field)) {
        lastChange.set(change.field, { at: version.created_at, by: version.actor_id });
      }
    }
  }

  const fields = [
    ...new Set([...Object.keys(currentData), ...Object.keys(fieldSources)]),
  ].sort();
  return fields.map((field) => {
    const sourceColumn = fieldSources[field] ?? null;
    const imported =
      importedData !== null && field in importedData ? importedData[field] : null;
    const current = field in currentData ? currentData[field] : null;
    const last = lastChange.get(field);
    return {
      field,
      source_column: sourceColumn,
      source_value:
        lineage === null ? null : sourceValueFor(sourceRow, sourceColumn, field),
      imported_value: imported,
      current_value: current,
      changed_since_import: lineage !== null && !deepEqual(imported, current),
      last_changed_at: last?.at ?? null,
      last_changed_by: last?.by ?? null,
    };
  });
}

export function buildObjectLineage(
  objectId: string,
  currentData: Record<string, unknown>,
  lineage: ObjectLineage | null,
  versions: readonly ObjectVersion[],
): ApiObjectLineage {
  return {
    object_id: objectId,
    source:
      lineage === null
        ? null
        : {
            import_id: lineage.import_id,
            filename: lineage.filename,
            artifact_sha256: lineage.artifact_sha256,
            table_key: lineage.table_key,
            row_number: lineage.row_number,
            mapping_revision: lineage.mapping_revision,
            imported_at: lineage.imported_at,
          },
    fields: buildLineageFields(currentData, lineage, versions),
  };
}

function graphLabel(record: ObjectRecord): string {
  for (const key of ['name', 'title', 'email'] as const) {
    const value = record.data[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return record.id.slice(0, 8);
}

export interface GraphFetchers {
  listRelations(objectId: string): Promise<Relation[]>;
  getObject(id: string): Promise<ObjectRecord | null>;
  /** Object type key for a type id, null when unknown. */
  typeKey(typeId: string): string | null;
  /** Relation type key for a relation type id, null when unknown. */
  relationTypeKey(relationTypeId: string): string | null;
}

// Breadth first walk from the root over listRelations, at most GRAPH_MAX_NODES
// nodes. Edges are emitted only between returned nodes; truncated is set when
// a further live object was reachable past the cap (contract v12 section 3).
export async function buildObjectGraph(
  root: ObjectRecord,
  depth: 1 | 2,
  fetchers: GraphFetchers,
): Promise<ApiObjectGraph> {
  const nodes = new Map<string, { record: ObjectRecord; depth: number }>();
  const relations = new Map<string, Relation>();
  nodes.set(root.id, { record: root, depth: 0 });
  let frontier: ObjectRecord[] = [root];
  let truncated = false;

  for (let level = 0; level < depth && frontier.length > 0; level += 1) {
    const next: ObjectRecord[] = [];
    for (const record of frontier) {
      for (const relation of await fetchers.listRelations(record.id)) {
        relations.set(relation.id, relation);
        const otherId =
          relation.source_id === record.id ? relation.target_id : relation.source_id;
        if (nodes.has(otherId)) continue;
        const other = await fetchers.getObject(otherId);
        if (other === null) continue;
        if (nodes.size >= GRAPH_MAX_NODES) {
          truncated = true;
          continue;
        }
        nodes.set(otherId, { record: other, depth: level + 1 });
        next.push(other);
      }
    }
    frontier = next;
  }

  const nodeList: ApiGraphNode[] = [...nodes.entries()]
    .sort(([aId, a], [bId, b]) => a.depth - b.depth || aId.localeCompare(bId))
    .map(([id, entry]) => ({
      id,
      type: fetchers.typeKey(entry.record.type_id) ?? entry.record.type_id,
      label: graphLabel(entry.record),
      depth: entry.depth,
    }));

  const edgeList: ApiGraphEdge[] = [...relations.values()]
    .filter((relation) => nodes.has(relation.source_id) && nodes.has(relation.target_id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((relation) => ({
      id: relation.id,
      relation_type:
        fetchers.relationTypeKey(relation.relation_type_id) ?? relation.relation_type_id,
      source_id: relation.source_id,
      target_id: relation.target_id,
    }));

  return { root_id: root.id, nodes: nodeList, edges: edgeList, truncated };
}

export function registerHistoryRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'History is unavailable');
  };

  app.get('/objects/:id/history', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const history = deps.history;
    if (history === undefined) return unavailable();
    const limit = parseHistoryLimit(
      (request.query as Record<string, unknown> | undefined)?.limit,
    );
    const result = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const versions = await history.listVersions(tx, id, limit);
      // complete describes the oldest stored entry, which a full page may not
      // reach; fetch deeper only in that case.
      const probe =
        versions.length === limit && limit < HISTORY_MAX_LIMIT
          ? await history.listVersions(tx, id, HISTORY_MAX_LIMIT)
          : versions;
      const complete = historyComplete(probe);
      const historyResult: ApiObjectHistory = {
        object_id: id,
        entries: buildHistoryEntries(versions),
        complete,
      };
      return historyResult;
    });
    return reply.send(successEnvelope(result, ctx.requestId));
  });

  app.get('/objects/:id/lineage', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const history = deps.history;
    if (history === undefined) return unavailable();
    const result = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const record = await deps.objects.get(tx, id);
      if (record === null) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const lineage = await history.lineage(tx, id);
      const versions = await history.listVersions(tx, id, HISTORY_MAX_LIMIT);
      return buildObjectLineage(id, record.data, lineage, versions);
    });
    return reply.send(successEnvelope(result, ctx.requestId));
  });

  app.get('/objects/:id/graph', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const depth = parseGraphDepth(
      (request.query as Record<string, unknown> | undefined)?.depth,
    );
    const result = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const root = await deps.objects.get(tx, id);
      if (root === null) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const typeKeyById = new Map<string, string>();
      for (const type of await deps.objectTypes.list(tx, {})) {
        typeKeyById.set(type.id, type.key);
      }
      const relationKeyById = new Map<string, string>();
      for (const relationType of await deps.relationTypes.list(tx)) {
        relationKeyById.set(relationType.id, relationType.key);
      }
      return buildObjectGraph(root, depth, {
        listRelations: (objectId) => deps.relations.listForObject(tx, objectId),
        getObject: (objectId) => deps.objects.get(tx, objectId),
        typeKey: (typeId) => typeKeyById.get(typeId) ?? null,
        relationTypeKey: (relationTypeId) => relationKeyById.get(relationTypeId) ?? null,
      });
    });
    return reply.send(successEnvelope(result, ctx.requestId));
  });
}
