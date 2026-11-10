import { stableStringify } from '@bc/domain';

import type { FieldChange, GraphNode } from './types.ts';

export function humanizeField(field: string): string {
  const bare = field.startsWith('cf_') ? field.slice(3) : field;
  const words = bare.replace(/[_-]+/g, ' ').trim();
  if (!words) return field;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function valueToText(value: unknown): string {
  if (value === null || value === undefined) return 'Empty';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return stableStringify(value);
  return String(value);
}

export function displayValueText(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return stableStringify(value);
  return String(value);
}

export function truncateText(text: string, limit = 80): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}...`, truncated: true };
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function actorText(actorId: string | null | undefined, currentPrincipalId?: string | null): string {
  if (!actorId) return 'System';
  if (currentPrincipalId && actorId === currentPrincipalId) return 'You';
  const short = actorId.length > 8 ? actorId.slice(0, 8) : actorId;
  return `Teammate ${short}`;
}

export function historySummary(entry: {
  change: 'created' | 'updated' | 'archived' | 'restored' | 'snapshot';
  changes: FieldChange[];
}): string {
  switch (entry.change) {
    case 'created':
      return entry.changes.length === 1 ? 'Created with 1 field' : `Created with ${entry.changes.length} fields`;
    case 'archived':
      return 'Archived';
    case 'restored':
      return 'Restored';
    case 'snapshot':
      return 'Current values recorded';
    case 'updated':
      if (entry.changes.length === 0) return 'Updated record';
      if (entry.changes.length === 1) return 'Changed 1 field';
      return `Changed ${entry.changes.length} fields`;
  }
}

export function relationWords(relationType: string): string {
  const known: Record<string, string> = {
    contact_company: 'contact and company',
    deal_contact: 'deal and contact',
    deal_company: 'deal and company',
    lead_contact: 'lead and contact',
    campaign_segment: 'campaign and segment',
    activity_contact: 'activity and contact',
  };
  if (known[relationType]) return known[relationType];
  const parts = relationType.split(/[_-]+/).filter(Boolean);
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  const words = parts.join(' ').trim();
  return words || 'linked record';
}

export function graphNodeTitle(node: GraphNode): string {
  return node.label && node.label.trim() ? node.label : node.id;
}
