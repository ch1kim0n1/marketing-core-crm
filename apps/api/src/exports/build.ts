import { createHash } from 'node:crypto';

import type {
  ObjectRecord,
  ObjectRepository,
  ObjectType,
  ObjectTypeRepository,
  Relation,
  RelationRepository,
  RelationTypeReader,
  TenantContext,
  TenantTx,
  UnitOfWork,
} from '@bc/contracts';

import { createZip, type ZipEntry } from './zip.ts';

// Export archive builder (assistant-export-members contract). Collects every
// live object and, when requested, every relation inside one tenant
// transaction, then writes the zip in the given format. Relation rows carry
// relation_type_key next to the id, resolved through RelationTypeReader
// (contract v12.1); schema.json lists the relation type ids and keys
// referenced by the exported relations.

// The five ports the builder needs; ApiDeps satisfies this structurally.
export interface ExportStore {
  readonly uow: UnitOfWork;
  readonly objectTypes: ObjectTypeRepository;
  readonly objects: ObjectRepository;
  readonly relations: RelationRepository;
  readonly relationTypes: RelationTypeReader;
}

export const EXPORT_OBJECT_LIMIT = 200_000;
const PAGE_SIZE = 100;

export type ExportFormat = 'jsonl' | 'csv_bundle';

export interface ExportJobSpec {
  readonly id: string;
  readonly tenantId: string;
  readonly format: ExportFormat;
  readonly includeSchema: boolean;
  readonly includeRelations: boolean;
  readonly createdAt: string;
}

export interface ExportManifestFile {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ExportManifest {
  readonly export_id: string;
  readonly created_at: string;
  readonly workspace_id: string;
  readonly format: ExportFormat;
  readonly schema_versions: Record<string, number>;
  readonly record_counts: Record<string, number>;
  readonly relation_count: number;
  readonly files: ExportManifestFile[];
}

export interface BuiltExport {
  readonly zip: Uint8Array;
  readonly manifest: ExportManifest;
}

export class ExportTooLargeError extends Error {
  constructor() {
    super(`Export exceeds the ${EXPORT_OBJECT_LIMIT} object limit`);
    this.name = 'ExportTooLargeError';
  }
}

interface CollectedExport {
  readonly types: readonly ObjectType[];
  readonly objects: readonly ObjectRecord[];
  readonly relations: readonly Relation[];
  readonly relationTypeKeys: ReadonlyMap<string, string>;
}

async function collectExport(
  deps: ExportStore,
  tx: TenantTx,
  spec: ExportJobSpec,
): Promise<CollectedExport> {
  const types = await deps.objectTypes.list(tx, {});
  const objects: ObjectRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await deps.objects.list(tx, {
      limit: PAGE_SIZE,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    objects.push(...page.items);
    if (objects.length > EXPORT_OBJECT_LIMIT) throw new ExportTooLargeError();
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  const relations = new Map<string, Relation>();
  if (spec.includeRelations) {
    for (const record of objects) {
      for (const relation of await deps.relations.listForObject(tx, record.id)) {
        relations.set(relation.id, relation);
      }
    }
  }
  const sortedRelations = [...relations.values()].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
  );
  const relationTypeKeys = new Map<string, string>();
  for (const relationType of await deps.relationTypes.list(tx)) {
    relationTypeKeys.set(relationType.id, relationType.key);
  }
  return { types, objects, relations: sortedRelations, relationTypeKeys };
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function text(bytes: string): Uint8Array {
  return new TextEncoder().encode(bytes);
}

function typeInfoById(types: readonly ObjectType[]): Map<string, { key: string; version: number; schema: Record<string, unknown> }> {
  const map = new Map<string, { key: string; version: number; schema: Record<string, unknown> }>();
  for (const type of types) {
    map.set(type.id, { key: type.key, version: type.version, schema: type.schema_json });
  }
  return map;
}

function latestTypeByKey(types: readonly ObjectType[]): Map<string, ObjectType> {
  const map = new Map<string, ObjectType>();
  for (const type of types) {
    const current = map.get(type.key);
    if (current === undefined || type.version > current.version) map.set(type.key, type);
  }
  return map;
}

function schemaVersions(types: readonly ObjectType[]): Record<string, number> {
  const versions: Record<string, number> = {};
  for (const [key, type] of latestTypeByKey(types)) versions[key] = type.version;
  return Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b)));
}

function recordCounts(collected: CollectedExport): Record<string, number> {
  const info = typeInfoById(collected.types);
  const counts: Record<string, number> = {};
  for (const record of collected.objects) {
    const key = info.get(record.type_id)?.key ?? 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function objectJsonl(collected: CollectedExport): string {
  const info = typeInfoById(collected.types);
  return collected.objects
    .map((record) =>
      JSON.stringify({
        id: record.id,
        type: info.get(record.type_id)?.key ?? 'unknown',
        version: record.version,
        data: record.data,
        source_ref: record.source_ref,
        created_at: record.created_at,
      }),
    )
    .join('\n') + (collected.objects.length > 0 ? '\n' : '');
}

function relationTypeKeyFor(collected: CollectedExport, relationTypeId: string): string {
  return collected.relationTypeKeys.get(relationTypeId) ?? relationTypeId;
}

function relationsJsonl(collected: CollectedExport): string {
  return (
    collected.relations
      .map((relation) =>
        JSON.stringify({
          id: relation.id,
          relation_type: relation.relation_type_id,
          relation_type_key: relationTypeKeyFor(collected, relation.relation_type_id),
          source_id: relation.source_id,
          target_id: relation.target_id,
          created_at: relation.created_at,
        }),
      )
      .join('\n') + (collected.relations.length > 0 ? '\n' : '')
  );
}

// RFC 4180 cell: quote when the text contains a comma, quote or line break and
// double inner quotes. A leading = + - @ tab or CR gets an apostrophe prefix
// first so spreadsheets cannot evaluate it as a formula.
export function csvCell(value: unknown): string {
  let textValue: string;
  if (value === null || value === undefined) textValue = '';
  else if (typeof value === 'string') textValue = value;
  else if (typeof value === 'number' || typeof value === 'boolean') textValue = String(value);
  else textValue = JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(textValue)) textValue = `'${textValue}`;
  if (/[",\n\r]/.test(textValue)) {
    return `"${textValue.replace(/"/g, '""')}"`;
  }
  return textValue;
}

function csvRow(cells: readonly string[]): string {
  return cells.join(',');
}

function schemaProperties(type: ObjectType | undefined): string[] {
  const properties = type?.schema_json.properties;
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return [];
  }
  return Object.keys(properties).sort();
}

function typeCsvs(collected: CollectedExport): Array<{ name: string; csv: string }> {
  const info = typeInfoById(collected.types);
  const latest = latestTypeByKey(collected.types);
  const byKey = new Map<string, ObjectRecord[]>();
  for (const record of collected.objects) {
    const key = info.get(record.type_id)?.key ?? 'unknown';
    const list = byKey.get(key) ?? [];
    list.push(record);
    byKey.set(key, list);
  }
  const files: Array<{ name: string; csv: string }> = [];
  for (const key of [...byKey.keys()].sort()) {
    const records = byKey.get(key) ?? [];
    const columns = schemaProperties(latest.get(key));
    const lines = [csvRow(['id', ...columns].map(csvCell))];
    for (const record of records) {
      lines.push(csvRow([record.id, ...columns.map((column) => record.data[column])].map(csvCell)));
    }
    files.push({ name: `${key}.csv`, csv: lines.join('\n') + '\n' });
  }
  return files;
}

function relationsCsv(collected: CollectedExport): string {
  const lines = [csvRow(['relation_type', 'relation_type_key', 'source_id', 'target_id'].map(csvCell))];
  for (const relation of collected.relations) {
    lines.push(
      csvRow(
        [
          relation.relation_type_id,
          relationTypeKeyFor(collected, relation.relation_type_id),
          relation.source_id,
          relation.target_id,
        ].map(csvCell),
      ),
    );
  }
  return lines.join('\n') + '\n';
}

function schemaJson(collected: CollectedExport): string {
  const relationTypeIds = [...new Set(collected.relations.map((r) => r.relation_type_id))].sort();
  return (
    JSON.stringify(
      {
        object_types: [...collected.types]
          .sort((a, b) => a.key.localeCompare(b.key) || a.version - b.version)
          .map((type) => ({
            id: type.id,
            key: type.key,
            version: type.version,
            schema_json: type.schema_json,
            status: type.status,
          })),
        relation_types: relationTypeIds.map((id) => ({
          id,
          key: collected.relationTypeKeys.get(id) ?? null,
        })),
      },
      null,
      2,
    ) + '\n'
  );
}

// Builds the zip bytes and the manifest. File order in the archive is
// manifest.json first, then the remaining files sorted by name.
export async function buildExportArchive(
  deps: ExportStore,
  ctx: TenantContext,
  spec: ExportJobSpec,
): Promise<BuiltExport> {
  const collected = await deps.uow.withTenant(ctx, (tx) => collectExport(deps, tx, spec));

  const files = new Map<string, string>();
  if (spec.format === 'jsonl') {
    files.set('objects.jsonl', objectJsonl(collected));
    if (spec.includeRelations) files.set('relations.jsonl', relationsJsonl(collected));
  } else {
    for (const file of typeCsvs(collected)) files.set(file.name, file.csv);
    if (spec.includeRelations) files.set('relations.csv', relationsCsv(collected));
  }
  if (spec.includeSchema) files.set('schema.json', schemaJson(collected));

  const manifestFiles: ExportManifestFile[] = [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, content]) => ({
      name,
      sha256: sha256Hex(content),
      bytes: text(content).byteLength,
    }));

  const manifest: ExportManifest = {
    export_id: spec.id,
    created_at: spec.createdAt,
    workspace_id: spec.tenantId,
    format: spec.format,
    schema_versions: schemaVersions(collected.types),
    record_counts: recordCounts(collected),
    relation_count: collected.relations.length,
    files: manifestFiles,
  };

  const entries: ZipEntry[] = [
    { name: 'manifest.json', bytes: text(JSON.stringify(manifest, null, 2) + '\n') },
    ...[...files.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, content]) => ({ name, bytes: text(content) })),
  ];
  return { zip: createZip(entries), manifest };
}
