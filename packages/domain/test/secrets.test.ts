import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { openSecret, parseSecretKey, sealSecret, verifyWebhookSignature, webhookSignature } from '../src/secrets.ts';

const key = randomBytes(32);
const tenant = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

describe('secrets', () => {
  it('round trips and never contains the plaintext', () => {
    const sealed = sealSecret(key, tenant, 'model_key', 'sk-test-0000000000000000');
    expect(sealed).not.toContain('sk-test');
    expect(openSecret(key, tenant, 'model_key', sealed)).toBe('sk-test-0000000000000000');
  });

  it('fails for another tenant, purpose, key or a changed value', () => {
    const sealed = sealSecret(key, tenant, 'model_key', 'value');
    expect(() => openSecret(key, other, 'model_key', sealed)).toThrow();
    expect(() => openSecret(key, tenant, 'webhook_secret', sealed)).toThrow();
    expect(() => openSecret(randomBytes(32), tenant, 'model_key', sealed)).toThrow();
    const parts = sealed.split('.');
    parts[3] = Buffer.from('other').toString('base64url');
    expect(() => openSecret(key, tenant, 'model_key', parts.join('.'))).toThrow();
  });

  it('parses the server key', () => {
    expect(parseSecretKey(undefined)).toBeNull();
    expect(parseSecretKey(key.toString('base64'))?.length).toBe(32);
    expect(() => parseSecretKey('c2hvcnQ=')).toThrow();
  });

  it('signs and verifies webhook bodies', () => {
    const sig = webhookSignature('whsec_x', 1700000000, '{"a":1}');
    expect(sig).toMatch(/^v1=[a-f0-9]{64}$/);
    expect(verifyWebhookSignature('whsec_x', 1700000000, '{"a":1}', sig, 1700000100)).toBe(true);
    expect(verifyWebhookSignature('whsec_x', 1700000000, '{"a":2}', sig, 1700000100)).toBe(false);
    expect(verifyWebhookSignature('whsec_x', 1700000000, '{"a":1}', sig, 1700001000)).toBe(false);
  });
});
