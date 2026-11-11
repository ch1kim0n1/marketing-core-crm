import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Server-only (node:crypto); import from '@bc/domain/secrets', never from browser code.
// M10 secret sealing for values the server must use again later (workspace model keys,
// webhook signing secrets). AES-256-GCM with a 32-byte key from BC_SECRET_KEY (base64).
// The additional data binds a sealed value to its tenant and purpose, so a value copied
// to another row or tenant fails to open. Format: v1.<iv>.<tag>.<ciphertext>, base64url.

export type SecretPurpose = 'model_key' | 'webhook_secret' | 'connector_token';

export function parseSecretKey(raw: string | undefined): Buffer | null {
  if (raw === undefined || raw.trim() === '') return null;
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error('BC_SECRET_KEY must be 32 bytes, base64 encoded');
  return key;
}

function aad(tenantId: string, purpose: SecretPurpose): Buffer {
  return Buffer.from(`bc:${purpose}:${tenantId}`, 'utf8');
}

export function sealSecret(key: Buffer, tenantId: string, purpose: SecretPurpose, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(tenantId, purpose));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

/** Throws when the value was tampered with, sealed for another tenant or purpose, or with another key. */
export function openSecret(key: Buffer, tenantId: string, purpose: SecretPurpose, sealed: string): string {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported sealed secret format');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1]!, 'base64url'));
  decipher.setAAD(aad(tenantId, purpose));
  decipher.setAuthTag(Buffer.from(parts[2]!, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final()]).toString('utf8');
}

/** Webhook signature header value: 'v1=' + hex HMAC-SHA256 of `${timestamp}.${body}`. */
export function webhookSignature(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`;
}

/** Constant-time check a receiver can use; rejects timestamps older than toleranceSecs. */
export function verifyWebhookSignature(
  secret: string,
  timestamp: number,
  body: string,
  header: string,
  nowSecs: number,
  toleranceSecs = 300,
): boolean {
  if (!Number.isInteger(timestamp) || Math.abs(nowSecs - timestamp) > toleranceSecs) return false;
  const expected = Buffer.from(webhookSignature(secret, timestamp, body));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
