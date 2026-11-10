import { DomainError } from '@bc/contracts';
import type { FilterAst, FilterClause } from '@bc/contracts';

// Compiles the typed FilterAst contract into parameterized SQL over the
// objects.data jsonb column. Field names and values always travel as bind
// parameters; nothing from the AST is interpolated into SQL text.

const FIELD_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_FILTER_DEPTH = 8;

const CLAUSE_CMPS = new Set<FilterClause['cmp']>([
  'eq',
  'neq',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_null',
  'not_null',
]);

export interface CompiledFilter {
  sql: string;
  params: unknown[];
}

interface ValidationIssue {
  path: string;
  reason: string;
}

function isFilterAstNode(value: unknown): value is FilterAst {
  return (
    value !== null &&
    typeof value === 'object' &&
    'op' in value &&
    'clauses' in value &&
    !('field' in value)
  );
}

function isFilterClauseNode(value: unknown): value is FilterClause {
  return (
    value !== null &&
    typeof value === 'object' &&
    'field' in value &&
    'cmp' in value &&
    !('op' in value)
  );
}

function validateClause(clause: FilterClause, path: string, issues: ValidationIssue[]): void {
  if (typeof clause.field !== 'string' || !FIELD_PATTERN.test(clause.field)) {
    issues.push({ path: `${path}.field`, reason: 'field must match [a-z_][a-z0-9_]{0,62}' });
  }
  if (!CLAUSE_CMPS.has(clause.cmp)) {
    issues.push({ path: `${path}.cmp`, reason: 'unsupported comparison operator' });
    return;
  }
  const hasValue = clause.value !== undefined;
  if (clause.cmp === 'is_null' || clause.cmp === 'not_null') {
    if (hasValue) {
      issues.push({ path: `${path}.value`, reason: `${clause.cmp} takes no value` });
    }
    return;
  }
  if (!hasValue) {
    issues.push({ path: `${path}.value`, reason: `${clause.cmp} requires a value` });
    return;
  }
  const type = typeof clause.value;
  if (clause.value !== null && type !== 'string' && type !== 'number' && type !== 'boolean') {
    issues.push({ path: `${path}.value`, reason: 'value must be string, number, boolean or null' });
    return;
  }
  if (clause.cmp === 'contains' && type !== 'string') {
    issues.push({ path: `${path}.value`, reason: 'contains requires a string value' });
  }
  if (
    (clause.cmp === 'gt' || clause.cmp === 'gte' || clause.cmp === 'lt' || clause.cmp === 'lte') &&
    clause.value === null
  ) {
    issues.push({ path: `${path}.value`, reason: `${clause.cmp} does not accept null` });
  }
}

function validateAst(node: FilterAst, path: string, depth: number, issues: ValidationIssue[]): void {
  if (depth > MAX_FILTER_DEPTH) {
    issues.push({ path, reason: `filter nesting exceeds ${MAX_FILTER_DEPTH} levels` });
    return;
  }
  if (node.op !== 'and' && node.op !== 'or') {
    issues.push({ path: `${path}.op`, reason: "op must be 'and' or 'or'" });
  }
  if (!Array.isArray(node.clauses)) {
    issues.push({ path: `${path}.clauses`, reason: 'clauses must be an array' });
    return;
  }
  node.clauses.forEach((child, index) => {
    const childPath = `${path}.clauses[${index}]`;
    if (isFilterClauseNode(child)) {
      validateClause(child, childPath, issues);
    } else if (isFilterAstNode(child)) {
      validateAst(child, childPath, depth + 1, issues);
    } else {
      issues.push({ path: childPath, reason: 'clause must be a comparison or a nested and/or group' });
    }
  });
}

// Comparison operators per JSON value type. Ordering comparisons are guarded
// by jsonb_typeof so rows holding a different JSON type simply do not match.
const ORDER_OPS: Record<string, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };

function compileClause(
  clause: FilterClause,
  params: unknown[],
  nextParam: () => number,
): string {
  const fieldParam = nextParam();
  params.push(clause.field);

  if (clause.cmp === 'is_null') {
    return `(data ->> $${fieldParam}) IS NULL`;
  }
  if (clause.cmp === 'not_null') {
    return `(data ->> $${fieldParam}) IS NOT NULL`;
  }
  if (clause.cmp === 'eq' && clause.value === null) {
    return `(data ->> $${fieldParam}) IS NULL`;
  }
  if (clause.cmp === 'neq' && clause.value === null) {
    return `(data ->> $${fieldParam}) IS NOT NULL`;
  }
  if (clause.cmp === 'contains') {
    const valueParam = nextParam();
    params.push(clause.value);
    return `position($${valueParam} in (data ->> $${fieldParam})) > 0`;
  }
  if (clause.cmp === 'eq') {
    const valueParam = nextParam();
    params.push(JSON.stringify(clause.value));
    return `(data -> $${fieldParam}) = $${valueParam}::jsonb`;
  }
  if (clause.cmp === 'neq') {
    const valueParam = nextParam();
    params.push(JSON.stringify(clause.value));
    return `(data -> $${fieldParam}) IS DISTINCT FROM $${valueParam}::jsonb`;
  }

  // Ordering comparisons: pick the JSON type guard and cast from the value type.
  const op = ORDER_OPS[clause.cmp];
  if (op === undefined) {
    throw new DomainError('VALIDATION_ERROR', `Unsupported comparison ${clause.cmp}`);
  }
  const valueParam = nextParam();
  params.push(clause.value);
  if (typeof clause.value === 'number') {
    return `(jsonb_typeof(data -> $${fieldParam}) = 'number' AND (data ->> $${fieldParam})::numeric ${op} $${valueParam}::numeric)`;
  }
  if (typeof clause.value === 'boolean') {
    return `(jsonb_typeof(data -> $${fieldParam}) = 'boolean' AND (data ->> $${fieldParam})::boolean ${op} $${valueParam}::boolean)`;
  }
  return `(jsonb_typeof(data -> $${fieldParam}) = 'string' AND (data ->> $${fieldParam}) ${op} $${valueParam})`;
}

function compileNode(
  node: FilterAst | FilterClause,
  params: unknown[],
  state: { next: number },
): string {
  const nextParam = () => {
    const value = state.next;
    state.next += 1;
    return value;
  };
  if (isFilterClauseNode(node)) {
    return compileClause(node, params, nextParam);
  }
  const children = node.clauses.map((child) => compileNode(child, params, state));
  if (children.length === 0) {
    return 'TRUE';
  }
  const joiner = node.op === 'or' ? ' OR ' : ' AND ';
  return `(${children.join(joiner)})`;
}

// Validates the AST and returns a SQL boolean expression plus bind params.
// startParam is the first free $n placeholder in the surrounding query.
export function compileFilter(filter: FilterAst, startParam = 1): CompiledFilter {
  if (filter === null || typeof filter !== 'object' || !Array.isArray(filter.clauses)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid object filter', [
      { path: 'filter', reason: 'filter must be an and/or group with a clauses array' },
    ]);
  }
  const issues: ValidationIssue[] = [];
  validateAst(filter, 'filter', 0, issues);
  if (issues.length > 0) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid object filter', issues);
  }
  const params: unknown[] = [];
  const sql = compileNode(filter, params, { next: startParam });
  return { sql, params };
}
