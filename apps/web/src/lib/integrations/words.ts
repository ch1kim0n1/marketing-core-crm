import type {
  ApiKeyScope,
  CustomFieldKind,
  CustomFieldType,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEventType,
} from './api.ts';
import type { ModelKeyStatus } from './api.ts';

// Plain words for the settings screens. Every label here is what a
// nontechnical person reads; raw enum values stay in the data layer.

export const CUSTOM_FIELD_TYPE_LABELS: Record<CustomFieldType, string> = {
  contact: 'Contacts',
  company: 'Companies',
  deal: 'Deals',
  lead: 'Leads',
  campaign: 'Campaigns',
};

export const CUSTOM_FIELD_TYPE_ORDER: CustomFieldType[] = ['contact', 'company', 'deal', 'lead', 'campaign'];

export const CUSTOM_FIELD_TYPE_SINGULAR: Record<CustomFieldType, string> = {
  contact: 'contact',
  company: 'company',
  deal: 'deal',
  lead: 'lead',
  campaign: 'campaign',
};

export const CUSTOM_FIELD_KIND_LABELS: Record<CustomFieldKind, string> = {
  text: 'Text',
  number: 'Number',
  date: 'Date',
  boolean: 'Yes or no',
  select: 'Choice list',
};

export const CUSTOM_FIELD_KIND_ORDER: CustomFieldKind[] = ['text', 'number', 'date', 'boolean', 'select'];

// Same pattern the API applies to CustomFieldCreate.key.
export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

// Makes a first draft of the field key from the label: lowercase words
// joined by underscores. The person can still edit it before saving.
export function suggestFieldKey(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  if (slug === '') return '';
  return /^[a-z]/.test(slug) ? slug : `field_${slug}`.slice(0, 40);
}

export function fieldKeyError(key: string): string | null {
  if (!FIELD_KEY_PATTERN.test(key)) {
    return 'Use lowercase letters, numbers and underscores, starting with a letter.';
  }
  return null;
}

export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  read: 'Read only',
  write: 'Read and write',
};

export const API_KEY_SCOPE_HINTS: Record<ApiKeyScope, string> = {
  read: 'Can read records and the activity log.',
  write: 'Can also add, edit and remove records. It cannot change settings.',
};

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  'object.created': 'A record is created',
  'object.updated': 'A record is changed',
  'object.archived': 'A record is removed',
  'object.restored': 'A record is restored',
  'relation.created': 'Two records are linked',
  'relation.deleted': 'A link between records is removed',
  'import.rolled_back': 'An import is undone',
};

export const WEBHOOK_EVENT_ORDER: WebhookEventType[] = [
  'object.created',
  'object.updated',
  'object.archived',
  'object.restored',
  'relation.created',
  'relation.deleted',
  'import.rolled_back',
];

export function webhookEventLabel(eventType: string): string {
  if (eventType === 'webhook.test') return 'A test message';
  return WEBHOOK_EVENT_LABELS[eventType as WebhookEventType] ?? eventType;
}

export function webhookEventsText(endpoint: Pick<WebhookEndpoint, 'event_types'>): string {
  return endpoint.event_types.map(webhookEventLabel).join(', ');
}

export function deliveryStatusLabel(status: WebhookDelivery['status']): string {
  switch (status) {
    case 'pending':
      return 'Waiting to send';
    case 'delivered':
      return 'Delivered';
    case 'failed':
      return 'Failed';
    default:
      return status;
  }
}

// last_error is a short code from the dispatcher; show it in plain words.
export function deliveryErrorText(code: string | null): string {
  if (!code) return '';
  if (code === 'timeout') return 'The address did not answer in time.';
  if (code === 'network') return 'The address could not be reached.';
  if (code === 'blocked_address') return 'The address is not allowed.';
  if (code === 'bad_url') return 'The address is not valid.';
  const http = /^http_(\d+)$/.exec(code);
  if (http) return `The address answered ${http[1]}.`;
  return code;
}

export function lastDeliveryText(endpoint: WebhookEndpoint): string {
  const last = endpoint.last_delivery;
  if (!last) return 'No deliveries yet';
  const when = formatDayTime(last.at);
  const status =
    last.status === 'delivered'
      ? 'delivered'
      : last.status === 'failed'
        ? 'failed'
        : 'waiting to send';
  const http = typeof last.http_status === 'number' ? ` (HTTP ${last.http_status})` : '';
  return `Last ${status}${http} ${when}`.trim();
}

export function formatDayTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export type WebhookUrlRejectReason =
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'credentials_not_allowed'
  | 'localhost_not_allowed'
  | 'metadata_host_not_allowed'
  | 'address_not_allowed';

// Same checks the API applies to webhook URLs, returning the short reason
// code the API puts in error details. The mock reuses this so both sides
// agree on what is allowed.
export function webhookUrlReason(url: string): WebhookUrlRejectReason | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'invalid_url';
  }
  if (parsed.protocol !== 'https:') {
    return 'scheme_not_allowed';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'credentials_not_allowed';
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'localhost_not_allowed';
  }
  if (METADATA_HOSTS.has(host)) {
    return 'metadata_host_not_allowed';
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isBlockedAddress(bare)) {
    return 'address_not_allowed';
  }
  return null;
}

const WEBHOOK_URL_MESSAGES: Record<WebhookUrlRejectReason, string> = {
  invalid_url: 'Enter a full web address, like https://example.com/hooks.',
  scheme_not_allowed: 'Use an https:// address. Plain http:// addresses are only allowed on development servers.',
  credentials_not_allowed: 'Do not put a username or password in the address.',
  localhost_not_allowed: 'This address cannot be your own computer. Use the public address of your server.',
  metadata_host_not_allowed: 'This address is not allowed.',
  address_not_allowed: 'This address points at a private network, which is not allowed.',
};

// Client-side check that mirrors the API rules closely enough to catch the
// common mistakes before the request. The server still validates.
export function webhookUrlError(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed === '') return 'Enter the address that should receive events.';
  if (trimmed.length < 8 || trimmed.length > 2048) {
    return 'The address must be between 8 and 2048 characters.';
  }
  const reason = webhookUrlReason(trimmed);
  return reason === null ? null : WEBHOOK_URL_MESSAGES[reason];
}

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

function isBlockedAddress(host: string): boolean {
  if (isPrivateIpv4(host)) return true;
  // IPv6 checks only apply to real IPv6 literals; a hostname can start with
  // the same letters without being an address.
  return host.includes(':') && isLocalIpv6(host);
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 0
  );
}

function isLocalIpv6(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return bare === '::1' || bare.startsWith('fe80:') || bare.startsWith('fc') || bare.startsWith('fd');
}

export function modelKeyStatusText(status: ModelKeyStatus): string {
  switch (status.source) {
    case 'workspace':
      return status.last4 ? `Using your key ending in ${status.last4}` : 'Using your own AI key';
    case 'server':
      return 'Using the Business Core key';
    default:
      return 'No AI key set';
  }
}

export function modelKeyDetailText(status: ModelKeyStatus): string {
  if (status.source === 'workspace' && status.model) return `Model: ${status.model}`;
  if (status.source === 'server' && status.model) return `Model: ${status.model}`;
  return '';
}

// ------------------------------------------------------- detected sources

const DETECTED_SYSTEM_LABELS: Record<string, string> = {
  hubspot: 'HubSpot',
  pipedrive: 'Pipedrive',
};

const DETECTED_OBJECT_LABELS: Record<string, string> = {
  contacts: 'contacts',
  companies: 'companies',
  deals: 'deals',
  persons: 'people',
  organizations: 'organizations',
};

export function detectedSourceSystemLabel(system: string): string {
  return DETECTED_SYSTEM_LABELS[system] ?? system;
}

export function detectedSourceObjectLabel(object: string): string {
  return DETECTED_OBJECT_LABELS[object] ?? object;
}

// The note MapStep shows above the mapping when the profile detected a
// known export format.
export function detectedSourceNote(source: { system: string; object: string }): string {
  return `This looks like a ${detectedSourceSystemLabel(source.system)} ${detectedSourceObjectLabel(source.object)} export. We filled in the usual columns for you; check them before you continue.`;
}
