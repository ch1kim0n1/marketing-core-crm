import { detectSource, normalizeHeader } from './detect.ts';
import type {
  ImportProfile,
  InferredType,
  ParsedArtifact,
  ProfileColumn,
  ProfileTable,
  SourceRow,
} from './types.ts';

const TYPE_PRIORITY: InferredType[] = [
  'array',
  'boolean',
  'integer',
  'decimal',
  'datetime',
  'date',
  'email',
  'string',
];

const OVERLAP_THRESHOLD = 0.5;

function isRealDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  return isRealDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function isIsoDateTime(text: string): boolean {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!m) return false;
  const [, y, mo, d, hh, mm, ss] = m;
  if (!isRealDate(Number(y), Number(mo), Number(d))) return false;
  if (Number(hh) > 23 || Number(mm) > 59) return false;
  if (ss !== undefined && Number(ss) > 59) return false;
  return true;
}

export function classifyValue(value: string): InferredType {
  const t = value.trim();
  if (t.startsWith('[')) {
    try {
      if (Array.isArray(JSON.parse(t))) return 'array';
    } catch {
      // Not JSON, fall through to scalar checks.
    }
  }
  if (/^(?:true|false)$/i.test(t)) return 'boolean';
  if (/^-?\d+$/.test(t) && Number.isSafeInteger(Number(t))) return 'integer';
  if (/^-?\d+\.\d+$/.test(t)) return 'decimal';
  if (isIsoDateTime(t)) return 'datetime';
  if (isIsoDate(t)) return 'date';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return 'email';
  return 'string';
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function isNullValue(value: string | null | undefined): boolean {
  return value === null || value === undefined || value === '';
}

interface ColumnStats {
  name: string;
  nulls: number;
  nonNull: number;
  typeCounts: Map<InferredType, number>;
  distinct: Set<string>;
}

interface TableStats {
  key: string;
  headers: string[];
  rowCount: number;
  sampledRows: number;
  truncated: boolean;
  columnOrder: string[];
  columns: Map<string, ColumnStats>;
}

function newColumnStats(name: string): ColumnStats {
  return { name, nulls: 0, nonNull: 0, typeCounts: new Map(), distinct: new Set() };
}

async function collectTableStats(
  table: ParsedArtifact['tables'][number],
  sampleSize: number,
): Promise<TableStats> {
  const rows: SourceRow[] = [];
  for await (const row of table.rows) rows.push(row);
  const rowCount = rows.length;
  const sampledRows = Math.min(sampleSize, rowCount);
  const sample = rows.slice(0, sampledRows);

  const columnOrder = [...table.columns];
  const seen = new Set(columnOrder);
  for (const row of sample) {
    for (const key of Object.keys(row.values)) {
      if (!seen.has(key)) {
        seen.add(key);
        columnOrder.push(key);
      }
    }
  }
  const columns = new Map<string, ColumnStats>();
  for (const name of columnOrder) columns.set(name, newColumnStats(name));

  for (const row of sample) {
    for (const name of columnOrder) {
      const col = columns.get(name);
      if (!col) continue;
      const value = row.values[name];
      if (isNullValue(value)) {
        col.nulls += 1;
        continue;
      }
      const text = value as string;
      col.nonNull += 1;
      const type = classifyValue(text);
      col.typeCounts.set(type, (col.typeCounts.get(type) ?? 0) + 1);
      col.distinct.add(text);
    }
  }

  return {
    key: table.key,
    headers: [...table.columns],
    rowCount,
    sampledRows,
    truncated: sampledRows < rowCount,
    columnOrder,
    columns,
  };
}

function buildProfileColumn(stats: ColumnStats, table: TableStats): ProfileColumn {
  const { sampledRows } = table;
  const nullRatio = sampledRows > 0 ? round4(stats.nulls / sampledRows) : 0;
  const uniqueRatio = sampledRows > 0 ? round4(stats.distinct.size / sampledRows) : 0;
  if (sampledRows === 0) {
    return {
      name: stats.name,
      inferred_type: 'empty',
      null_ratio: 0,
      unique_ratio: 0,
      evidence: ['no rows to profile'],
    };
  }
  const evidence = [
    `${stats.nulls} of ${sampledRows} sampled rows are null`,
    `${stats.distinct.size} distinct values`,
  ];
  if (table.truncated) {
    evidence.push(`statistics cover the first ${sampledRows} of ${table.rowCount} rows`);
  }
  if (stats.nonNull === 0) {
    return { name: stats.name, inferred_type: 'empty', null_ratio: nullRatio, unique_ratio: 0, evidence };
  }
  let best: InferredType = 'string';
  let bestCount = -1;
  let bestPriority = TYPE_PRIORITY.length;
  for (const [type, count] of stats.typeCounts) {
    const priority = TYPE_PRIORITY.indexOf(type);
    if (count > bestCount || (count === bestCount && priority < bestPriority)) {
      best = type;
      bestCount = count;
      bestPriority = priority;
    }
  }
  evidence.unshift(`${bestCount} of ${stats.nonNull} non-null values look like ${best}`);
  return { name: stats.name, inferred_type: best, null_ratio: nullRatio, unique_ratio: uniqueRatio, evidence };
}

function normalizeColumnName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function stripTrailingId(norm: string): string {
  return norm.length > 2 && norm.endsWith('id') ? norm.slice(0, -2) : norm;
}

function nameScore(a: string, b: string): number {
  const na = normalizeColumnName(a);
  const nb = normalizeColumnName(b);
  if (na === '' || nb === '') return 0;
  if (na === nb) return 1;
  const sa = stripTrailingId(na);
  const sb = stripTrailingId(nb);
  if (sa === sb && sa.length >= 2) return 0.8;
  return 0;
}

function uniqueRatio(col: ColumnStats, sampledRows: number): number {
  return sampledRows > 0 ? col.distinct.size / sampledRows : 0;
}

interface Direction {
  srcTable: number;
  srcCol: string;
  tgtTable: number;
  tgtCol: string;
  overlap: number;
  intersection: number;
  srcDistinct: number;
}

function evaluateDirection(
  srcTable: number,
  srcColName: string,
  src: ColumnStats,
  tgtTable: number,
  tgtColName: string,
  tgt: ColumnStats,
): Direction | null {
  if (src.distinct.size === 0 || tgt.distinct.size === 0) return null;
  const [small, large] =
    src.distinct.size <= tgt.distinct.size ? [src.distinct, tgt.distinct] : [tgt.distinct, src.distinct];
  let intersection = 0;
  for (const value of small) {
    if (large.has(value)) intersection += 1;
  }
  const overlap = intersection / src.distinct.size;
  if (overlap < OVERLAP_THRESHOLD) return null;
  return {
    srcTable,
    srcCol: srcColName,
    tgtTable,
    tgtCol: tgtColName,
    overlap,
    intersection,
    srcDistinct: src.distinct.size,
  };
}

export async function profileArtifact(
  parsed: ParsedArtifact,
  opts?: { sampleSize?: number },
): Promise<ImportProfile> {
  const sampleSize = opts?.sampleSize ?? Number.MAX_SAFE_INTEGER;
  const tableStats: TableStats[] = [];
  for (const table of parsed.tables) {
    tableStats.push(await collectTableStats(table, sampleSize));
  }

  const profileTables: ProfileTable[] = tableStats.map((stats) => {
    const detected = detectSource(stats.headers);
    return {
      key: stats.key,
      row_count: stats.rowCount,
      columns: stats.columnOrder.map((name) => {
        const col = stats.columns.get(name);
        return col ? buildProfileColumn(col, stats) : {
          name,
          inferred_type: 'empty' as InferredType,
          null_ratio: 0,
          unique_ratio: 0,
          evidence: ['no rows to profile'],
        };
      }),
      key_candidates: stats.columnOrder.filter((name) => {
        const col = stats.columns.get(name);
        return (
          col !== undefined &&
          stats.sampledRows > 0 &&
          col.nulls === 0 &&
          col.distinct.size === stats.sampledRows
        );
      }),
      relation_candidates: [],
      ...(detected === null ? {} : { detected_source: detected }),
    };
  });

  const warnings = [...parsed.warnings];
  for (const table of profileTables) {
    for (const col of table.columns) {
      if (col.inferred_type === 'array') {
        warnings.push('ARRAY_NOT_SCALAR');
      }
    }
    const detected = table.detected_source;
    const normalizedColumns = new Set(table.columns.map((col) => normalizeHeader(col.name)));
    if (
      detected !== undefined &&
      detected.system === 'hubspot' &&
      detected.object === 'deals' &&
      normalizedColumns.has('amount') &&
      !normalizedColumns.has('currency')
    ) {
      warnings.push('Amount has no currency column, so it was not mapped.');
    }
  }

  for (let a = 0; a < tableStats.length; a += 1) {
    for (let b = a + 1; b < tableStats.length; b += 1) {
      const sa = tableStats[a]!;
      const sb = tableStats[b]!;
      for (const colAName of sa.columnOrder) {
        const colA = sa.columns.get(colAName);
        if (!colA) continue;
        for (const colBName of sb.columnOrder) {
          const colB = sb.columns.get(colBName);
          if (!colB) continue;
          const score = nameScore(colAName, colBName);
          if (score === 0) continue;
          const dirAB = evaluateDirection(a, colAName, colA, b, colBName, colB);
          const dirBA = evaluateDirection(b, colBName, colB, a, colAName, colA);
          const viable = [dirAB, dirBA].filter((d): d is Direction => d !== null);
          if (viable.length === 0) continue;
          const urA = uniqueRatio(colA, sa.sampledRows);
          const urB = uniqueRatio(colB, sb.sampledRows);
          let chosen: Direction[];
          let bothDirections = false;
          if (viable.length === 1) {
            chosen = viable;
          } else if (Math.abs(urA - urB) < 1e-9) {
            chosen = viable;
            bothDirections = true;
          } else {
            chosen = [urA < urB ? dirAB! : dirBA!];
          }
          for (const dir of chosen) {
            const srcStats = tableStats[dir.srcTable]!;
            const tgtStats = tableStats[dir.tgtTable]!;
            const evidence = [
              `${dir.intersection} of ${dir.srcDistinct} distinct values in ${srcStats.key}.${dir.srcCol} appear in ${tgtStats.key}.${dir.tgtCol}`,
              score === 1
                ? 'column names match after normalization'
                : 'column names match after ignoring a trailing id',
            ];
            if (bothDirections) {
              evidence.push('both directions have equal uniqueness; both are reported');
            } else if (viable.length === 2) {
              evidence.push('direction chosen because the source column has the lower unique_ratio');
            }
            if (srcStats.truncated || tgtStats.truncated) {
              evidence.push('based on sampled rows');
            }
            profileTables[dir.srcTable]!.relation_candidates.push({
              source_column: dir.srcCol,
              target_table: tgtStats.key,
              target_column: dir.tgtCol,
              overlap_ratio: round4(dir.overlap),
              confidence: round4(dir.overlap * score),
              evidence,
            });
          }
        }
      }
    }
  }

  return {
    artifact_sha256: parsed.sha256,
    parser_version: parsed.parser_version,
    tables: profileTables,
    warnings,
  };
}
