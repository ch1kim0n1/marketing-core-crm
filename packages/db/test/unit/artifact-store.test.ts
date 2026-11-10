import { describe, expect, it } from 'vitest';

import { createMemoryArtifactStore, createS3ArtifactStore } from '../../src/index.ts';

const EXPIRES_SEC = 900;

function expectExpiresAbout(expiresAt: string, expiresSec: number): void {
  const delta = Date.parse(expiresAt) - Date.now();
  expect(delta).toBeGreaterThan(expiresSec * 1000 - 5_000);
  expect(delta).toBeLessThanOrEqual(expiresSec * 1000);
}

describe('createMemoryArtifactStore.createDownloadUrl', () => {
  it('returns a url containing the key and an expires_at about expiresSec ahead', async () => {
    const store = createMemoryArtifactStore();
    const key = 'tenant/t-a/exports/e-1/export.zip';
    const result = await store.createDownloadUrl(key, EXPIRES_SEC);
    expect(decodeURIComponent(result.url)).toContain(key);
    expectExpiresAbout(result.expires_at, EXPIRES_SEC);
  });
});

describe('createS3ArtifactStore.createDownloadUrl', () => {
  it('presigns a GET url offline: contains the key and expires_at tracks expiresSec', async () => {
    const store = createS3ArtifactStore({
      endpoint: 'http://localhost:59000',
      bucket: 'bc-dev-artifacts',
      region: 'us-east-1',
      accessKeyId: 'synthetic-access-key',
      secretAccessKey: 'synthetic-secret-key',
      forcePathStyle: true,
    });
    const key = 'tenant/t-a/exports/e-1/export.zip';
    const result = await store.createDownloadUrl(key, EXPIRES_SEC);
    expect(decodeURIComponent(result.url)).toContain(key);
    expect(result.url).toContain('X-Amz-Signature=');
    expectExpiresAbout(result.expires_at, EXPIRES_SEC);
  });
});
