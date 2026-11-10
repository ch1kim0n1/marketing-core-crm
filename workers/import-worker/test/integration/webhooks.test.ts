import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from 'pg';

import type {
  Capability,
  TenantContext,
  Uuid,
  WebhookDispatchStore,
  WebhookRepository,
} from '@bc/contracts';
import {
  applyDevRoles,
  createDb,
  envOr,
  runMigrate,
  runSeedSynthetic,
  seedOwnerSubject,
  type DbHandle,
} from '@bc/db';
import { parseSecretKey, sealSecret, verifyWebhookSignature } from '@bc/domain/secrets';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createWebhookDispatcher } from '../../src/webhooks.ts';

// Integration test for the webhook dispatcher against real Postgres. It needs
// db10's WebhookDispatchStore on the DbHandle. Databases use the
// c10_ prefix so lanes never collide on the shared dev Postgres.

const DB_PREFIX = 'c10_';
const WEBHOOK_SECRET = 'whsec_integration_test_secret';
const SECRET_KEY_B64 = randomBytes(32).toString('base64');
const SECRET_KEY = parseSecretKey(SECRET_KEY_B64)!;

function dispatchStore(db: DbHandle): WebhookDispatchStore | undefined {
  return (db as unknown as { webhookDispatch?: WebhookDispatchStore }).webhookDispatch;
}

function webhookRepo(db: DbHandle): WebhookRepository | undefined {
  return (db as unknown as { webhooks?: WebhookRepository }).webhooks;
}


interface TenantFixture {
  tenantId: Uuid;
  principalId: Uuid;
  contactTypeId: Uuid;
}

interface ItDb {
  name: string;
  db: DbHandle;
  admin: Client;
  tenant: TenantFixture;
  close(): Promise<void>;
}

function urlForDatabase(base: URL, dbName: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${dbName}`;
  return url.toString();
}

function urlForRole(base: URL, role: string, password: string, dbName: string): string {
  const url = new URL(base.toString());
  url.username = role;
  url.password = password;
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function scalarId(admin: Client, sql: string, params: unknown[], label: string): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`Fixture lookup failed for ${label}`);
  return id;
}

async function setupItDb(): Promise<ItDb> {
  const base = new URL(envOr('MIGRATION_DATABASE_URL'));
  const maintenanceUrl = urlForDatabase(base, 'postgres');
  const dbName = `${DB_PREFIX}${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

  const maintenance = new Client({ connectionString: maintenanceUrl });
  await maintenance.connect();
  try {
    await maintenance.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await maintenance.end();
  }

  const superUrl = urlForDatabase(base, dbName);
  try {
    await runMigrate({ connectionString: superUrl });
    await applyDevRoles({ connectionString: superUrl });

    const admin = new Client({ connectionString: superUrl });
    await admin.connect();
    try {
      await runSeedSynthetic({ connectionString: superUrl });

      const tenantId = await scalarId(admin, 'SELECT id FROM public.tenants WHERE slug = $1', ['tenant-a'], 'tenant-a');
      const subject = seedOwnerSubject('tenant-a');
      const principalId = await scalarId(
        admin,
        'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
        [tenantId, subject],
        'tenant-a principal',
      );
      const roleId = await scalarId(
        admin,
        `SELECT r.id FROM public.roles r
         JOIN public.memberships m ON m.tenant_id = r.tenant_id AND m.role_id = r.id
         WHERE r.tenant_id = $1 AND r.name = 'owner' AND m.principal_id = $2`,
        [tenantId, principalId],
        'tenant-a owner role',
      );
      const contactTypeId = await scalarId(
        admin,
        'SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = $2 AND version = 1',
        [tenantId, 'contact'],
        'tenant-a contact type',
      );

      await admin.query('BEGIN');
      try {
        await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        await admin.query(
          `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
           VALUES ($1, $2, '*', '*')`,
          [tenantId, roleId],
        );
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => {});
        throw error;
      }

      const runtimePassword = envOr('BC_RUNTIME_PASSWORD');
      const db = createDb({
        databaseUrl: urlForRole(base, 'bc_runtime', runtimePassword, dbName),
      });
      return {
        name: dbName,
        db,
        admin,
        tenant: { tenantId, principalId, contactTypeId },
        async close() {
          await db.close();
          await admin.end();
          const dropper = new Client({ connectionString: maintenanceUrl });
          await dropper.connect();
          try {
            await dropper.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          } finally {
            await dropper.end();
          }
        },
      };
    } catch (error) {
      await admin.end().catch(() => {});
      throw error;
    }
  } catch (error) {
    const dropper = new Client({ connectionString: maintenanceUrl });
    await dropper.connect();
    try {
      await dropper.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await dropper.end();
    }
    throw error;
  }
}

let t: ItDb | undefined;

beforeAll(async () => {
  t = await setupItDb();
}, 120_000);

afterAll(async () => {
  await t?.close();
});

describe('webhook dispatcher (Postgres)', () => {
  it('delivers one signed request for a created object and marks the delivery delivered', async () => {
    if (t === undefined) throw new Error('test database was not set up');
    const store = dispatchStore(t.db);
    const webhooks = webhookRepo(t.db);
    if (store === undefined || webhooks === undefined) throw new Error('store missing');

    const received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const ctx: TenantContext = {
        tenantId: t.tenant.tenantId,
        principalId: t.tenant.principalId,
        requestId: 'webhook-it',
        capabilities: new Set<Capability>(),
      };
      const created = await t.db.uow.withTenant(ctx, async (tx) => {
        const endpoint = await webhooks.create(tx, {
          url: `http://127.0.0.1:${port}/hook`,
          event_types: ['object.created'],
          signing_secret_sealed: sealSecret(
            SECRET_KEY,
            t.tenant.tenantId,
            'webhook_secret',
            WEBHOOK_SECRET,
          ),
        });
        const object = await t.db.objects.create(tx, {
          type_id: t.tenant.contactTypeId,
          data: { name: 'Webhook Integration', email: 'wh@example.com' },
        });
        return { endpoint, object };
      });

      const dispatcher = createWebhookDispatcher({
        store,
        uow: t.db.uow,
        secretKey: SECRET_KEY_B64,
        allowInsecure: true,
        logger: () => undefined,
      });
      const claimed = await dispatcher.runOnce();
      expect(claimed).toBeGreaterThanOrEqual(1);
      expect(received).toHaveLength(1);

      const hit = received[0]!;
      const headers = hit.headers;
      const body = JSON.parse(hit.body) as Record<string, unknown>;
      expect(headers['content-type']).toBe('application/json');
      expect(headers['user-agent']).toBe('BusinessCore-Webhooks/1');
      expect(body['type']).toBe('object.created');
      expect(body['workspace_id']).toBe(t.tenant.tenantId);
      expect(typeof body['id']).toBe('string');
      expect(typeof body['created_at']).toBe('string');

      const data = body['data'] as Record<string, unknown>;
      const payload = data['data'] as Record<string, unknown>;
      expect(payload['object_id']).toBe(created.object.id);
      expect(payload['version']).toBe(1);
      // The outbox fan-out carries ids and versions only, never record values.
      expect(hit.body).not.toContain('wh@example.com');
      expect(hit.body).not.toContain('Webhook Integration');

      const timestamp = Number(headers['bc-webhook-timestamp']);
      const signature = String(headers['bc-webhook-signature']);
      expect(
        verifyWebhookSignature(
          WEBHOOK_SECRET,
          timestamp,
          hit.body,
          signature,
          Math.floor(Date.now() / 1000),
        ),
      ).toBe(true);
      expect(headers['bc-webhook-id']).toBe(body['id']);

      const deliveries = await t.db.uow.withTenant(ctx, (tx) =>
        webhooks.listDeliveries(tx, created.endpoint.id, 10),
      );
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.status).toBe('delivered');
      expect(deliveries[0]!.last_http_status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
