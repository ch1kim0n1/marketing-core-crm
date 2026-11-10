// Webhook endpoint URL policy (contract v12 section 6). Copied from
// apps/api/src/webhook-url.ts so the worker applies the same address rules
// after DNS resolution. isBlockedIp is exported for the dispatcher's
// resolveHost check; isSafeWebhookUrl mirrors the API's creation-time gate.

import { isIP } from 'node:net';

export interface WebhookUrlCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

function ipToBytes(ip: string): number[] | null {
  const family = isIP(ip);
  if (family === 4) {
    return ip.split('.').map((part) => Number(part));
  }
  if (family !== 6) return null;

  // Expand :: shorthand and map embedded IPv4 tails to hex groups.
  let text = ip.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = tail.split('.').map((part) => Number(part));
    if (v4.length !== 4 || v4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null;
    }
    const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    text = `${text.slice(0, lastColon)}:${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':');
  const tailParts =
    halves.length === 2
      ? halves[1] === '' || halves[1] === undefined
        ? []
        : halves[1].split(':')
      : [];
  const missing = 8 - head.length - tailParts.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array<string>(Math.max(missing, 0)).fill('0'), ...tailParts];
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

function inRange(bytes: number[], start: number[], bits: number): boolean {
  let remaining = bits;
  for (let index = 0; index < bytes.length && remaining > 0; index += 1) {
    const byteBits = Math.min(8, remaining);
    const mask = byteBits === 8 ? 0xff : (0xff << (8 - byteBits)) & 0xff;
    if (((bytes[index] ?? 0) & mask) !== ((start[index] ?? 0) & mask)) return false;
    remaining -= byteBits;
  }
  return true;
}

const V4_LOOPBACK = [127, 0, 0, 0];
const V4_THIS_NET = [0, 0, 0, 0];
const V4_PRIVATE_10 = [10, 0, 0, 0];
const V4_PRIVATE_172 = [172, 16, 0, 0];
const V4_PRIVATE_192 = [192, 168, 0, 0];
const V4_LINK_LOCAL = [169, 254, 0, 0];

const V6_LOOPBACK = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
const V6_LINK_LOCAL = [0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const V6_UNIQUE_LOCAL = [0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

export function isBlockedIp(ip: string): boolean {
  const bytes = ipToBytes(ip);
  if (bytes === null) return true;
  if (isIP(ip) === 4) {
    return (
      inRange(bytes, V4_LOOPBACK, 8) ||
      inRange(bytes, V4_THIS_NET, 8) ||
      inRange(bytes, V4_PRIVATE_10, 8) ||
      inRange(bytes, V4_PRIVATE_172, 12) ||
      inRange(bytes, V4_PRIVATE_192, 16) ||
      inRange(bytes, V4_LINK_LOCAL, 16)
    );
  }
  // ::1 is covered by the /128 loopback range; IPv4-mapped and
  // IPv4-compatible tails get the IPv4 rules.
  if (inRange(bytes, V6_LOOPBACK, 128)) return true;
  if (inRange(bytes, V6_LINK_LOCAL, 10)) return true;
  if (inRange(bytes, V6_UNIQUE_LOCAL, 7)) return true;
  const isMapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  const isCompat = bytes.slice(0, 12).every((byte) => byte === 0);
  if (isMapped || isCompat) {
    return isBlockedIp(bytes.slice(12).join('.'));
  }
  return false;
}

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

// Returns ok:false with a short reason for URLs that must not receive
// webhooks: non-http(s) schemes (http only when allowInsecure), embedded
// credentials, localhost names, and loopback/private/link-local/metadata
// addresses. WHATWG URL parsing normalizes odd IPv4 spellings first.
// Hostnames are not resolved; DNS rebinding is out of scope here.
export function isSafeWebhookUrl(url: string, allowInsecure: boolean): WebhookUrlCheck {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol === 'https:') {
    // allowed
  } else if (parsed.protocol === 'http:' && allowInsecure) {
    // allowed
  } else {
    return { ok: false, reason: 'scheme_not_allowed' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'credentials_not_allowed' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, reason: 'localhost_not_allowed' };
  }
  if (METADATA_HOSTS.has(host)) {
    return { ok: false, reason: 'metadata_host_not_allowed' };
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0 && isBlockedIp(bare)) {
    return { ok: false, reason: 'address_not_allowed' };
  }
  return { ok: true };
}
