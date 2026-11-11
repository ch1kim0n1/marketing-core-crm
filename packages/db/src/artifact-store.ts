import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import type { ArtifactStore } from '@bc/contracts';

export interface S3ArtifactStoreConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchKey' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

// S3-compatible artifact store (AWS SDK v3). Works against AWS S3 and the local
// MinIO dev service; forcePathStyle is required for MinIO path-style URLs.
export function createS3ArtifactStore(config: S3ArtifactStoreConfig): ArtifactStore {
  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    async createUploadUrl(key: string, expiresSec: number) {
      const command = new PutObjectCommand({ Bucket: config.bucket, Key: key });
      const url = await getSignedUrl(client, command, { expiresIn: expiresSec });
      return {
        url,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },

    async createDownloadUrl(key: string, expiresSec: number) {
      const command = new GetObjectCommand({ Bucket: config.bucket, Key: key });
      const url = await getSignedUrl(client, command, { expiresIn: expiresSec });
      return {
        url,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },

    async head(key: string) {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
        );
        return { size: result.ContentLength ?? 0 };
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    },

    async *read(key: string): AsyncIterable<Uint8Array> {
      const result = await client.send(
        new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      const body = result.Body;
      if (body === undefined) return;
      // Node runtime delivers a Readable (async iterable of Buffer); browsers
      // and some transports deliver a web ReadableStream.
      if (Symbol.asyncIterator in Object(body)) {
        for await (const chunk of body as AsyncIterable<Uint8Array>) {
          yield chunk;
        }
        return;
      }
      const stream = body as ReadableStream<Uint8Array>;
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          if (value !== undefined) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },

    async put(key: string, bytes: Uint8Array) {
      await client.send(
        new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: bytes }),
      );
    },

    async delete(key: string) {
      // DeleteObject is already idempotent: removing an absent key succeeds.
      await client.send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    },

    async ensureCors(origins: readonly string[]) {
      await client.send(
        new PutBucketCorsCommand({
          Bucket: config.bucket,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [...origins],
                AllowedMethods: ['PUT', 'GET'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3000,
              },
            ],
          },
        }),
      );
    },
  };
}

// In-memory ArtifactStore for unit tests and the API contract-test fake.
// Presigned URLs are opaque placeholders; callers use put()/read() directly.
export function createMemoryArtifactStore(): ArtifactStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async createUploadUrl(key: string, expiresSec: number) {
      return {
        url: `memory://artifact-store/${encodeURIComponent(key)}?expires=${expiresSec}`,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },

    async createDownloadUrl(key: string, expiresSec: number) {
      return {
        url: `memory://artifact-store/${encodeURIComponent(key)}?download=1&expires=${expiresSec}`,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },

    async head(key: string) {
      const bytes = objects.get(key);
      return bytes === undefined ? null : { size: bytes.byteLength };
    },

    async *read(key: string): AsyncIterable<Uint8Array> {
      const bytes = objects.get(key);
      if (bytes === undefined) return;
      const CHUNK = 64 * 1024;
      for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
        yield bytes.slice(offset, offset + CHUNK);
      }
    },

    async put(key: string, bytes: Uint8Array) {
      objects.set(key, bytes.slice());
    },

    async delete(key: string) {
      objects.delete(key);
    },
  };
}
