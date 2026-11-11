import type { FilterAst, ReadinessExample, ReadinessRaw } from '@bc/contracts';

// Readiness scoring (CONTRACTS [M11c] section 4). Pure: the same ReadinessRaw
// always produces the same report. Levels are 1 to 5; a metric whose
// denominator is 0 has value null and level null, and an area or the overall
// score is the floor of the mean of its non-null levels.

export type ReadinessRecommendation = 'fix_now' | 'next' | 'leave' | 'no_data';
export type ReadinessLevelLabel = 'Needs repair' | 'Fragile' | 'Usable' | 'Solid' | 'Ready';

export interface ReadinessAction {
  readonly kind: 'open_records';
  readonly type_key: 'contact' | 'company' | 'deal';
  readonly label: string;
  readonly filter_ast: FilterAst;
}

export interface ScoredMetric {
  readonly key: string;
  readonly label: string;
  readonly value: number | null;
  readonly unit: 'percent' | 'count';
  readonly level: number | null;
  readonly target: string;
  readonly count: number | null;
  readonly total: number | null;
  readonly examples: readonly ReadinessExample[];
  readonly action: ReadinessAction | null;
}

export interface ScoredArea {
  readonly key: string;
  readonly title: string;
  readonly level: number | null;
  readonly recommendation: ReadinessRecommendation;
  readonly summary: string;
  readonly metrics: readonly ScoredMetric[];
}

export interface ScoredReadiness {
  readonly overall_level: number | null;
  readonly overall_label: string;
  readonly areas: readonly ScoredArea[];
}

const LEVEL_LABELS: Record<number, ReadinessLevelLabel> = {
  1: 'Needs repair',
  2: 'Fragile',
  3: 'Usable',
  4: 'Solid',
  5: 'Ready',
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

// Percent metrics score the one-decimal percentage the report shows, so the
// level always matches the displayed value.
function percentValue(count: number, total: number): number | null {
  if (total === 0) return null;
  return round1((count / total) * 100);
}

function standardPercentLevel(p: number): number {
  if (p >= 95) return 5;
  if (p >= 85) return 4;
  if (p >= 70) return 3;
  if (p >= 50) return 2;
  return 1;
}

function freshnessPercentLevel(p: number): number {
  if (p >= 70) return 5;
  if (p >= 50) return 4;
  if (p >= 30) return 3;
  if (p >= 15) return 2;
  return 1;
}

// Lower is better: the percentage of rows that are duplicates.
function duplicateEmailLevel(p: number): number {
  if (p === 0) return 5;
  if (p <= 1) return 4;
  if (p <= 3) return 3;
  if (p <= 8) return 2;
  return 1;
}

// Lower is better: the percentage of open deals not updated in 30 days.
function staleDealLevel(p: number): number {
  if (p === 0) return 5;
  if (p <= 5) return 4;
  if (p <= 15) return 3;
  if (p <= 30) return 2;
  return 1;
}

function managersLevel(count: number): number {
  if (count >= 2) return 5;
  if (count === 1) return 2;
  return 1;
}

function expiredInvitationsLevel(count: number): number {
  if (count === 0) return 5;
  if (count <= 2) return 4;
  return 3;
}

function idleApiKeysLevel(count: number): number {
  if (count === 0) return 5;
  if (count === 1) return 4;
  if (count <= 3) return 3;
  return 2;
}

function plansWaitingLevel(count: number): number {
  if (count === 0) return 5;
  if (count <= 2) return 4;
  if (count <= 5) return 3;
  return 2;
}

// The filter language cannot express "has a relation", "is a valid email" or
// "stage is final", so only the two missing-field cases get an action.
const MISSING_EMAIL_ACTION: ReadinessAction = {
  kind: 'open_records',
  type_key: 'contact',
  label: 'Show contacts without an email',
  filter_ast: {
    op: 'or',
    clauses: [
      { field: 'email', cmp: 'is_null' },
      { field: 'email', cmp: 'eq', value: '' },
    ],
  },
};

const MISSING_AMOUNT_ACTION: ReadinessAction = {
  kind: 'open_records',
  type_key: 'deal',
  label: 'Show deals without an amount',
  filter_ast: {
    op: 'or',
    clauses: [
      { field: 'amount_minor', cmp: 'is_null' },
      { field: 'amount_minor', cmp: 'lte', value: 0 },
    ],
  },
};

interface MetricBase {
  readonly key: string;
  readonly label: string;
  readonly target: string;
  readonly examples: (raw: ReadinessRaw) => readonly ReadinessExample[];
  readonly action?: ReadinessAction;
}

interface PercentMetric extends MetricBase {
  readonly kind: 'percent';
  readonly numerator: (raw: ReadinessRaw) => number;
  readonly denominator: (raw: ReadinessRaw) => number;
  readonly levelOf: (p: number) => number;
}

interface CountMetric extends MetricBase {
  readonly kind: 'count';
  readonly count: (raw: ReadinessRaw) => number;
  readonly levelOf: (count: number) => number;
}

type MetricDef = PercentMetric | CountMetric;

const NO_EXAMPLES = (): readonly ReadinessExample[] => [];

// Count metrics measure workspace hygiene, so they have no data when the
// workspace has no members at all: there is no usage to assess. Every other
// workspace gets a level even at count 0 (for example "0 expired
// invitations" is genuinely good).
function hasPeopleData(raw: ReadinessRaw): boolean {
  return raw.members.total > 0;
}

function scoreMetric(def: MetricDef, raw: ReadinessRaw): ScoredMetric {
  if (def.kind === 'percent') {
    const count = def.numerator(raw);
    const total = def.denominator(raw);
    const value = percentValue(count, total);
    return {
      key: def.key,
      label: def.label,
      value,
      unit: 'percent',
      level: value === null ? null : def.levelOf(value),
      target: def.target,
      count,
      total,
      examples: def.examples(raw),
      action: def.action ?? null,
    };
  }
  const count = def.count(raw);
  const scored = hasPeopleData(raw);
  return {
    key: def.key,
    label: def.label,
    value: scored ? count : null,
    unit: 'count',
    level: scored ? def.levelOf(count) : null,
    target: def.target,
    count,
    total: null,
    examples: def.examples(raw),
    action: def.action ?? null,
  };
}

interface AreaDef {
  readonly key: string;
  readonly title: string;
  readonly metrics: readonly MetricDef[];
}

const AREA_DEFS: readonly AreaDef[] = [
  {
    key: 'data_quality',
    title: 'Data quality',
    metrics: [
      {
        kind: 'percent',
        key: 'contacts_with_email',
        label: 'Contacts with an email',
        target: '95% or more',
        numerator: (raw) => raw.contacts.with_email,
        denominator: (raw) => raw.contacts.total,
        levelOf: standardPercentLevel,
        examples: (raw) => raw.examples.contacts_without_email,
        action: MISSING_EMAIL_ACTION,
      },
      {
        kind: 'percent',
        key: 'emails_valid',
        label: 'Valid email addresses',
        target: '95% or more',
        numerator: (raw) => raw.contacts.valid_email,
        denominator: (raw) => raw.contacts.with_email,
        levelOf: standardPercentLevel,
        examples: (raw) => raw.examples.contacts_without_email,
      },
      {
        kind: 'percent',
        key: 'contacts_with_name',
        label: 'Contacts with a name',
        target: '95% or more',
        numerator: (raw) => raw.contacts.with_name,
        denominator: (raw) => raw.contacts.total,
        levelOf: standardPercentLevel,
        examples: NO_EXAMPLES,
      },
      {
        kind: 'percent',
        key: 'duplicate_emails',
        label: 'Duplicate email addresses',
        target: 'none',
        numerator: (raw) => raw.contacts.duplicate_email_rows,
        denominator: (raw) => raw.contacts.total,
        levelOf: duplicateEmailLevel,
        examples: (raw) => raw.examples.duplicate_emails,
      },
    ],
  },
  {
    key: 'pipeline_hygiene',
    title: 'Pipeline hygiene',
    metrics: [
      {
        kind: 'percent',
        key: 'deals_have_amount',
        label: 'Open deals with an amount',
        target: '95% or more',
        numerator: (raw) => raw.deals.open_with_amount,
        denominator: (raw) => raw.deals.open,
        levelOf: standardPercentLevel,
        examples: (raw) => raw.examples.deals_without_amount,
        action: MISSING_AMOUNT_ACTION,
      },
      {
        kind: 'percent',
        key: 'deals_have_close_date',
        label: 'Open deals with a close date',
        target: '95% or more',
        numerator: (raw) => raw.deals.open_with_close_date,
        denominator: (raw) => raw.deals.open,
        levelOf: standardPercentLevel,
        examples: NO_EXAMPLES,
      },
      {
        kind: 'percent',
        key: 'stale_open_deals',
        label: 'Open deals not updated in 30 days',
        target: 'none',
        numerator: (raw) => raw.deals.open_stale_30d,
        denominator: (raw) => raw.deals.open,
        levelOf: staleDealLevel,
        examples: (raw) => raw.examples.stale_deals,
      },
    ],
  },
  {
    key: 'relationships',
    title: 'Connections between records',
    metrics: [
      {
        kind: 'percent',
        key: 'contacts_with_company',
        label: 'Contacts linked to a company',
        target: '95% or more',
        numerator: (raw) => raw.contacts.with_company,
        denominator: (raw) => raw.contacts.total,
        levelOf: standardPercentLevel,
        examples: (raw) => raw.examples.contacts_without_company,
      },
      {
        kind: 'percent',
        key: 'deals_with_contact',
        label: 'Deals linked to a contact',
        target: '95% or more',
        numerator: (raw) => raw.deals.with_contact,
        denominator: (raw) => raw.deals.total,
        levelOf: standardPercentLevel,
        examples: (raw) => raw.examples.deals_without_contact,
      },
    ],
  },
  {
    key: 'freshness',
    title: 'Freshness',
    metrics: [
      {
        kind: 'percent',
        key: 'records_touched_90d',
        label: 'Records updated in the last 90 days',
        target: '70% or more',
        numerator: (raw) => raw.records_touched_90d,
        denominator: (raw) => raw.records_total,
        levelOf: freshnessPercentLevel,
        examples: NO_EXAMPLES,
      },
    ],
  },
  {
    key: 'access',
    title: 'Ownership and access',
    metrics: [
      {
        kind: 'count',
        key: 'managers',
        label: 'Workspace managers',
        target: '2 or more',
        count: (raw) => raw.members.managers,
        levelOf: managersLevel,
        examples: NO_EXAMPLES,
      },
      {
        kind: 'count',
        key: 'expired_invitations',
        label: 'Expired invitations',
        target: 'none',
        count: (raw) => raw.invitations_expired,
        levelOf: expiredInvitationsLevel,
        examples: NO_EXAMPLES,
      },
      {
        kind: 'count',
        key: 'idle_api_keys',
        label: 'Idle API keys',
        target: 'none',
        count: (raw) => raw.api_keys_idle,
        levelOf: idleApiKeysLevel,
        examples: NO_EXAMPLES,
      },
    ],
  },
  {
    key: 'ai_readiness',
    title: 'AI readiness',
    metrics: [
      {
        kind: 'percent',
        key: 'records_ready_for_questions',
        label: 'Records ready for questions',
        target: '95% or more',
        numerator: (raw) => raw.contacts.ready_for_questions + raw.deals.ready_for_questions,
        denominator: (raw) => raw.contacts.total + raw.deals.total,
        levelOf: standardPercentLevel,
        examples: NO_EXAMPLES,
      },
      {
        kind: 'count',
        key: 'plans_waiting',
        label: 'Agent plans waiting over 3 days',
        target: 'none',
        count: (raw) => raw.agent_plans_waiting_3d,
        levelOf: plansWaitingLevel,
        examples: NO_EXAMPLES,
      },
    ],
  },
];

function recommendationFor(level: number | null): ReadinessRecommendation {
  if (level === null) return 'no_data';
  if (level <= 2) return 'fix_now';
  if (level === 3) return 'next';
  return 'leave';
}

// One plain sentence built from a "have one" metric, for example
// "Most deals have no amount: 12 of 40 open deals have one." The sentence is
// always true for the metric's counts: "Most" only appears when the missing
// side is the larger one.
function haveOneSentence(
  subject: string,
  problem: string,
  evidenceNoun: string,
  have: number,
  total: number,
): string {
  const missing = total - have;
  if (missing === 0) return `All ${evidenceNoun} have one.`;
  if (missing * 2 > total) {
    return `Most ${subject} ${problem}: ${have} of ${total} ${evidenceNoun} have one.`;
  }
  return `Some ${subject} ${problem}: ${missing} of ${total} ${evidenceNoun} have none.`;
}

// Exported for M11d setup suggestions: the reason on a suggested playbook is
// the same plain sentence the readiness report shows for that metric.
export function summaryForMetric(metric: ScoredMetric): string {
  const count = metric.count ?? 0;
  const total = metric.total ?? 0;
  switch (metric.key) {
    case 'contacts_with_email':
      return haveOneSentence('contacts', 'have no email', 'contacts', count, total);
    case 'emails_valid': {
      const missing = total - count;
      if (missing === 0) return 'Every contact email is valid.';
      if (missing * 2 > total) {
        return `Most contact emails are not valid: ${count} of ${total} are.`;
      }
      return `Some contact emails are not valid: ${missing} of ${total} are.`;
    }
    case 'contacts_with_name':
      return haveOneSentence('contacts', 'have no name', 'contacts', count, total);
    case 'duplicate_emails':
      return count === 0
        ? 'No contacts share an email address.'
        : `${count} of ${total} contacts share an email address.`;
    case 'deals_have_amount':
      return haveOneSentence('deals', 'have no amount', 'open deals', count, total);
    case 'deals_have_close_date':
      return haveOneSentence('deals', 'have no close date', 'open deals', count, total);
    case 'stale_open_deals':
      return count === 0
        ? 'Every open deal was updated in the last 30 days.'
        : `${count} of ${total} open deals were not updated in 30 days.`;
    case 'contacts_with_company':
      return haveOneSentence('contacts', 'have no company', 'contacts', count, total);
    case 'deals_with_contact':
      return haveOneSentence('deals', 'have no contact', 'deals', count, total);
    case 'records_touched_90d':
      return `${count} of ${total} records were updated in the last 90 days.`;
    case 'managers':
      return `This workspace has ${count} manager${count === 1 ? '' : 's'}.`;
    case 'expired_invitations':
      return count === 0
        ? 'No invitations have expired.'
        : `${count} invitation${count === 1 ? ' has' : 's have'} expired.`;
    case 'idle_api_keys':
      return count === 0
        ? 'No API keys are sitting idle.'
        : `${count} API key${count === 1 ? ' has' : 's have'} not been used for 90 days or more.`;
    case 'records_ready_for_questions':
      return `${count} of ${total} contacts and deals are ready for questions.`;
    case 'plans_waiting':
      return count === 0
        ? 'No agent plans are waiting over 3 days.'
        : `${count} agent plan${count === 1 ? ' has' : 's have'} been waiting over 3 days.`;
    default:
      return `${metric.label}: ${count}${metric.total === null ? '' : ` of ${metric.total}`}.`;
  }
}

function scoreArea(def: AreaDef, raw: ReadinessRaw): ScoredArea {
  const metrics = def.metrics.map((metric) => scoreMetric(metric, raw));
  const levels = metrics
    .map((metric) => metric.level)
    .filter((level): level is number => level !== null);
  const level =
    levels.length === 0
      ? null
      : Math.floor(levels.reduce((sum, value) => sum + value, 0) / levels.length);

  let lowest: ScoredMetric | null = null;
  for (const metric of metrics) {
    if (metric.level === null) continue;
    if (lowest === null || (metric.level as number) < (lowest.level as number)) {
      lowest = metric;
    }
  }

  let summary = 'Not enough data yet.';
  if (lowest !== null) {
    summary = summaryForMetric(lowest);
  }
  if (def.key === 'ai_readiness') {
    // ai_enabled is never scored; it is shown in the summary text only.
    summary += raw.ai_enabled
      ? ' AI is turned on for this workspace.'
      : ' AI is turned off for this workspace.';
  }

  return {
    key: def.key,
    title: def.title,
    level,
    recommendation: recommendationFor(level),
    summary,
    metrics,
  };
}

export function scoreReadiness(raw: ReadinessRaw): ScoredReadiness {
  const areas = AREA_DEFS.map((def) => scoreArea(def, raw));
  const areaLevels = areas
    .map((area) => area.level)
    .filter((level): level is number => level !== null);
  const overall =
    areaLevels.length === 0
      ? null
      : Math.floor(areaLevels.reduce((sum, value) => sum + value, 0) / areaLevels.length);
  return {
    overall_level: overall,
    overall_label:
      overall === null ? 'Not enough data yet' : (LEVEL_LABELS[overall] ?? 'Not enough data yet'),
    areas,
  };
}
