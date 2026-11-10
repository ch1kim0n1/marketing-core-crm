import type { DetectedSource } from './types.ts';

// Source-system detection from export header names only. Normalization is
// lowercase, trimmed, with runs of whitespace collapsed to one space, so
// "Record  ID" and "record id" are the same column. No row values are read.

export function normalizeHeader(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

interface Signature {
  system: DetectedSource['system'];
  object: DetectedSource['object'];
  /** Normalized header names that must all be present for confidence 1. */
  columns: readonly string[];
}

const SIGNATURES: readonly Signature[] = [
  {
    system: 'hubspot',
    object: 'contacts',
    columns: ['record id', 'first name', 'last name', 'email'],
  },
  {
    system: 'hubspot',
    object: 'companies',
    columns: ['record id', 'company name', 'company domain name'],
  },
  {
    system: 'hubspot',
    object: 'deals',
    columns: ['record id', 'deal name', 'deal stage', 'amount'],
  },
  {
    system: 'pipedrive',
    object: 'persons',
    columns: ['person - name', 'person - email'],
  },
  {
    system: 'pipedrive',
    object: 'organizations',
    columns: ['organization - name'],
  },
  {
    system: 'pipedrive',
    object: 'deals',
    columns: ['deal - title', 'deal - value', 'deal - currency', 'deal - stage'],
  },
];

function isOrganizationColumn(normalized: string): boolean {
  return (
    normalized === 'organization' ||
    normalized.startsWith('organization ') ||
    normalized.startsWith('organization-') ||
    normalized.startsWith('organization_')
  );
}

// Pipedrive person exports from other tools use plain Name and Email columns
// next to an Organization column instead of the Person - prefixed headers.
function matchesPipedrivePersons(normalizedHeaders: ReadonlySet<string>): boolean {
  if (normalizedHeaders.has('person - name') && normalizedHeaders.has('person - email')) return true;
  if (!normalizedHeaders.has('name') || !normalizedHeaders.has('email')) return false;
  for (const header of normalizedHeaders) {
    if (isOrganizationColumn(header)) return true;
  }
  return false;
}

function signatureMatch(
  signature: Signature,
  normalizedHeaders: ReadonlySet<string>,
): { matched: number; confidence: number } | null {
  if (signature.system === 'pipedrive' && signature.object === 'persons') {
    return matchesPipedrivePersons(normalizedHeaders) ? { matched: signature.columns.length, confidence: 1 } : null;
  }
  let matched = 0;
  for (const column of signature.columns) {
    if (normalizedHeaders.has(column)) matched += 1;
  }
  if (matched === signature.columns.length) return { matched, confidence: 1 };
  if (matched >= 3) return { matched, confidence: 0.8 };
  return null;
}

/** Detects a known CRM export from header names. Returns null for ordinary files. */
export function detectSource(headers: readonly string[]): DetectedSource | null {
  const normalizedHeaders = new Set(headers.map(normalizeHeader));
  let best: (DetectedSource & { matched: number; ratio: number }) | null = null;
  for (const signature of SIGNATURES) {
    const match = signatureMatch(signature, normalizedHeaders);
    if (match === null) continue;
    const ratio = match.matched / signature.columns.length;
    const candidate = {
      system: signature.system,
      object: signature.object,
      confidence: match.confidence,
      matched: match.matched,
      ratio,
    };
    if (
      best === null ||
      candidate.confidence > best.confidence ||
      (candidate.confidence === best.confidence &&
        (candidate.ratio > best.ratio ||
          (candidate.ratio === best.ratio && candidate.matched > best.matched)))
    ) {
      best = candidate;
    }
  }
  if (best === null) return null;
  return { system: best.system, object: best.object, confidence: best.confidence };
}
