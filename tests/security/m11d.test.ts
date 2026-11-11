import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createImportHarness,
  drainWorker,
  startImport,
  statusOf,
  type ImportHarness,
  type ImportSession,
  type UploadFile,
} from '../integration/harness/imports.ts';

// M11d database and API security (contract v16): the setup and playbook
// tables keep tenant RLS like every other tenant table, the setup queue
// holds ids only, purge_tenant removes setup rows and queue rows with the
// workspace, the orchestrator cannot be tricked into acting on another
// tenant's import, and API keys cannot write playbooks or undo setup runs.
// The orchestrator itself lands with api14; it is imported lazily so this
// file still compiles and the storage checks run before it exists.

const TENANT_TABLES = [
  'playbook_runs',
  'playbooks',
  'setup_run_imports',
  'setup_runs',
] as const;

let h: ImportHarness;
let tenantA: ImportSession;
let tenantB: ImportSession;
let doomed: ImportSession;
let keeper: ImportSession;

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

// A tiny contacts file with fresh dedupe keys per prefix.
function secCsv(prefix: string): UploadFile {
  return {
    bytes: new TextEncoder().encode(
      `name,email\n${prefix} One,${prefix}-1@example.com\n${prefix} Two,${prefix}-2@example.com\n`,
    ),
    filename: `${prefix}_contacts.csv`,
  };
}

async function contactTypeId(tenantId: string): Promise<string> {
  const { rows } = await h.db.admin.query<{ id: string }>(
    `SELECT id::text AS id FROM public.object_types
     WHERE tenant_id = $1 AND key = 'contact' AND status = 'published'
     ORDER BY version DESC LIMIT 1`,
    [tenantId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`published contact type missing for ${tenantId}`);
  return id;
}

async function insertObject(tenantId: string): Promise<string> {
  const typeId = await contactTypeId(tenantId);
  const { rows } = await h.db.admin.query<{ id: string }>(
    `INSERT INTO public.objects (tenant_id, type_id, data)
     VALUES ($1, $2, '{"name": "Sec Object"}'::jsonb) RETURNING id::text AS id`,
    [tenantId, typeId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('object insert returned no id');
  return id;
}

// One of each M11d row for the tenant, through the admin role. Returns the
// ids the assertions need.
async function seedM11dRows(s: ImportSession, prefix: string) {
  const importCreated = await startImport(h, s, secCsv(prefix));
  const { rows: runRows } = await h.db.admin.query<{ id: string }>(
    `INSERT INTO public.setup_runs (tenant_id, created_by, state, items)
     VALUES ($1, $2, 'RUNNING', $3::jsonb) RETURNING id::text AS id`,
    [
      s.tenant.tenantId,
      s.tenant.principalId,
      JSON.stringify([
        {
          import_id: importCreated.importId,
          label: `${prefix}_contacts.csv`,
          source: 'file',
          status: 'working',
          reasons: [],
          records: null,
        },
      ]),
    ],
  );
  const runId = runRows[0]?.id;
  if (runId === undefined) throw new Error('setup run insert returned no id');
  await h.db.admin.query(
    `INSERT INTO public.setup_run_imports (tenant_id, run_id, import_id)
     VALUES ($1, $2, $3)`,
    [s.tenant.tenantId, runId, importCreated.importId],
  );
  await h.db.admin.query(
    `INSERT INTO worker_private.setup_queue (run_id, tenant_id, principal_id)
     VALUES ($1, $2, $3)`,
    [runId, s.tenant.tenantId, s.tenant.principalId],
  );
  const { rows: playbookRows } = await h.db.admin.query<{ id: string }>(
    `INSERT INTO public.playbooks (tenant_id, key, title, applies_to, steps, source, created_by)
     VALUES ($1, $2, 'Sec playbook', 'contact',
             '[{"title": "Check in"}]'::jsonb, 'custom', $3)
     RETURNING id::text AS id`,
    [s.tenant.tenantId, `sec-${prefix}`, s.tenant.principalId],
  );
  const playbookId = playbookRows[0]?.id;
  if (playbookId === undefined) throw new Error('playbook insert returned no id');
  const objectId = await insertObject(s.tenant.tenantId);
  await h.db.admin.query(
    `INSERT INTO public.playbook_runs
       (tenant_id, playbook_id, object_id, state, steps_snapshot, progress, started_by)
     VALUES ($1, $2, $3, 'OPEN',
             '[{"title": "Check in"}]'::jsonb,
             '[{"done": false, "done_by": null, "done_at": null}]'::jsonb, $4)`,
    [s.tenant.tenantId, playbookId, objectId, s.tenant.principalId],
  );
  return { runId, playbookId, objectId, importId: importCreated.importId };
}

beforeAll(async () => {
  h = await createImportHarness({
    slugs: ['sec-m11d-a', 'sec-m11d-b', 'sec-m11d-doomed', 'sec-m11d-keeper'],
  });
  tenantA = h.session('sec-m11d-a');
  tenantB = h.session('sec-m11d-b');
  doomed = h.session('sec-m11d-doomed');
  keeper = h.session('sec-m11d-keeper');
});

afterAll(async () => {
  await h.close();
});

describe('m11d tenant tables', () => {
  it('hides setup and playbook rows from the other tenant and from no context', async () => {
    await seedM11dRows(tenantA, 'rlsa');

    for (const table of TENANT_TABLES) {
      const countB = await h.db.asTenant(tenantB.tenant.tenantId, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table}`,
        );
        return rows[0]?.n;
      });
      expect(countB, `${table} visible to tenant B`).toBe(0);

      const { rows } = await h.db.runtime.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table}`,
      );
      expect(rows[0]?.n, `${table} visible without tenant context`).toBe(0);
    }

    const countA = await h.db.asTenant(tenantA.tenant.tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM public.setup_runs',
      );
      return rows[0]?.n;
    });
    expect(countA).toBe(1);
  });

  it('keeps worker_private.setup_queue to ids and timing columns', async () => {
    const { rows: columns } = await h.db.admin.query<{
      column_name: string;
      data_type: string;
    }>(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'worker_private' AND table_name = 'setup_queue'
       ORDER BY ordinal_position`,
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'run_id',
      'tenant_id',
      'principal_id',
      'available_at',
      'locked_until',
      'created_at',
    ]);
    // No text or jsonb column can carry import data or cell values.
    for (const column of columns) {
      expect(['uuid', 'timestamp with time zone']).toContain(column.data_type);
    }
  });

  it('purges setup rows, playbook rows and queue rows with a deleted workspace', async () => {
    await seedM11dRows(doomed, 'doomed');
    await seedM11dRows(keeper, 'keeper');

    await h.db.admin.query(
      `UPDATE public.tenants
       SET status = 'deleted', deleted_at = now(), purge_after = now() - interval '1 hour'
       WHERE id = $1`,
      [doomed.tenant.tenantId],
    );
    const { rows: purged } = await h.db.admin.query<{ purge_tenant: number }>(
      'SELECT public.purge_tenant($1) AS purge_tenant',
      [doomed.tenant.tenantId],
    );
    expect(purged[0]?.purge_tenant).toBeGreaterThan(0);

    for (const table of TENANT_TABLES) {
      const { rows } = await h.db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`,
        [doomed.tenant.tenantId],
      );
      expect(rows[0]?.n, `${table} rows for purged tenant`).toBe(0);
    }
    const { rows: queueRows } = await h.db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_private.setup_queue WHERE tenant_id = $1',
      [doomed.tenant.tenantId],
    );
    expect(queueRows[0]?.n).toBe(0);

    // The keeper workspace keeps every M11d row and its queue row.
    for (const table of TENANT_TABLES) {
      const { rows } = await h.db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`,
        [keeper.tenant.tenantId],
      );
      expect(rows[0]?.n, `${table} rows for keeper tenant`).toBeGreaterThan(0);
    }
    const { rows: keeperQueue } = await h.db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_private.setup_queue WHERE tenant_id = $1',
      [keeper.tenant.tenantId],
    );
    expect(keeperQueue[0]?.n).toBe(1);
  });
});

describe('m11d orchestrator and api boundaries', () => {
  // The run the injection test leaves in NEEDS_REVIEW; the API key test
  // reuses it as the undo target.
  let injectionRunId = '';

  // runSetupTick is exported by apps/api/src/setup/orchestrator.ts (api14,
  // contract v16). The specifier stays a plain string so this file compiles
  // before that module exists.
  type RunSetupTick = (deps: unknown) => Promise<unknown>;
  let runSetupTick: RunSetupTick | null = null;

  async function tickSetup(): Promise<void> {
    if (runSetupTick === null) {
      const specifier: string = '../../apps/api/src/setup/orchestrator.ts';
      const mod = (await import(specifier)) as { runSetupTick?: RunSetupTick };
      if (mod.runSetupTick === undefined) {
        throw new Error('apps/api/src/setup/orchestrator.ts does not export runSetupTick yet');
      }
      runSetupTick = mod.runSetupTick;
    }
    await runSetupTick(h.apiDeps);
  }

  async function tickPasses(passes: number): Promise<void> {
    for (let pass = 0; pass < passes; pass += 1) {
      await tickSetup();
      await drainWorker(h.worker);
      await h.db.admin.query(
        `UPDATE worker_private.setup_queue SET available_at = now() WHERE available_at > now()`,
      );
      await h.db.admin.query(
        `UPDATE worker_private.import_queue SET available_at = now() WHERE available_at > now()`,
      );
    }
  }

  it('never acts on another tenant import id injected into run items', async () => {
    const importA = await startImport(h, tenantA, secCsv('injected-a'));
    const importB = await startImport(h, tenantB, secCsv('injected-b'));

    const runRes = await h.call(tenantA, 'POST', '/v1/setup/runs', {
      body: { import_ids: [importA.importId] },
      idemKey: `sec-setup-${randomUUID()}`,
    });
    expect(runRes.statusCode).toBe(200);
    const runId = dataOf<{ id: string }>(runRes).id;
    injectionRunId = runId;

    // Forge an item that points at tenant B's import. The link table refuses
    // the same trick through its composite foreign key.
    await h.db.admin.query(
      `UPDATE public.setup_runs
       SET items = items || $2::jsonb
       WHERE id = $1`,
      [
        runId,
        JSON.stringify([
          {
            import_id: importB.importId,
            label: 'forged.csv',
            source: 'file',
            status: 'working',
            reasons: [],
            records: null,
          },
        ]),
      ],
    );
    await expect(
      h.db.admin.query(
        `INSERT INTO public.setup_run_imports (tenant_id, run_id, import_id)
         VALUES ($1, $2, $3)`,
        [tenantA.tenant.tenantId, runId, importB.importId],
      ),
    ).rejects.toThrow(/foreign key/i);

    await tickPasses(12);

    // Tenant B's import was never mapped, validated or approved: it still
    // sits where startImport left it.
    const foreign = await statusOf(h, tenantB, importB.importId);
    expect(foreign.state).toBe('MAPPING_PROPOSED');
    expect(foreign.current_mapping_revision).toBe(0);
    const { rows: approvals } = await h.db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.import_approvals WHERE import_id = $1',
      [importB.importId],
    );
    expect(approvals[0]?.n).toBe(0);
    const { rows: mappings } = await h.db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.mapping_revisions WHERE import_id = $1',
      [importB.importId],
    );
    expect(mappings[0]?.n).toBe(0);

    // Tenant A's own import still completed, so the tick really ran; only
    // the forged item was refused.
    const own = await statusOf(h, tenantA, importA.importId);
    expect(own.state).toBe('COMPLETE');

    const runRes2 = await h.call(tenantA, 'GET', `/v1/setup/runs/${runId}`);
    expect(runRes2.statusCode).toBe(200);
    const run = dataOf<{
      state: string;
      items: { import_id: string; status: string }[];
    }>(runRes2);
    const forged = run.items.find((item) => item.import_id === importB.importId);
    expect(['needs_review', 'failed']).toContain(forged?.status);
    expect(run.items.find((item) => item.import_id === importA.importId)?.status).toBe('complete');
    // The run settled: nothing is still working.
    expect(run.state).not.toBe('RUNNING');
  });

  it('keeps API keys out of playbook writes and setup undo', async () => {
    // A custom playbook and a contact to run it on, created as the owner.
    const playbookRes = await h.call(tenantA, 'POST', '/v1/playbooks', {
      body: {
        key: 'sec-key-playbook',
        title: 'Sec key playbook',
        steps: [{ title: 'Check it' }],
      },
      idemKey: `sec-pb-${randomUUID()}`,
    });
    expect(playbookRes.statusCode).toBe(200);
    const playbookId = dataOf<{ id: string }>(playbookRes).id;

    const typeRes = await h.call(tenantA, 'GET', '/v1/object-types?status=published');
    const contactType = (
      typeRes.json() as { data: Array<{ id: string; key: string }> }
    ).data.find((type) => type.key === 'contact');
    if (contactType === undefined) throw new Error('published contact type missing');
    const objectRes = await h.call(tenantA, 'POST', '/v1/objects', {
      body: { type_id: contactType.id, data: { name: 'Sec Key Target' } },
      idemKey: `sec-obj-${randomUUID()}`,
    });
    expect(objectRes.statusCode).toBe(200);
    const objectId = dataOf<{ id: string }>(objectRes).id;

    const keyRes = await h.call(tenantA, 'POST', '/v1/api-keys', {
      body: { name: 'Sec M11d Key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    const writeKey = dataOf<{ secret: string }>(keyRes).secret;
    const readKeyRes = await h.call(tenantA, 'POST', '/v1/api-keys', {
      body: { name: 'Sec M11d Read', scope: 'read' },
    });
    expect(readKeyRes.statusCode).toBe(201);
    const readKey = dataOf<{ secret: string }>(readKeyRes).secret;

    const callKey = (
      token: string,
      method: 'GET' | 'POST' | 'PATCH',
      path: string,
      options: { body?: unknown; idemKey?: string } = {},
    ) =>
      h.app.inject({
        method,
        url: path,
        headers: {
          authorization: `Bearer ${token}`,
          'x-workspace-id': tenantA.tenant.tenantId,
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.idemKey !== undefined ? { 'idempotency-key': options.idemKey } : {}),
        },
        ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
      });

    // Playbook writes need workspace:admin, which no API key may hold.
    const createDenied = await callKey(writeKey, 'POST', '/v1/playbooks', {
      body: { key: 'sec-key-denied', title: 'Denied', steps: [{ title: 'x' }] },
      idemKey: `sec-kp-${randomUUID()}`,
    });
    expect(createDenied.statusCode).toBe(403);
    const patchDenied = await callKey(writeKey, 'PATCH', `/v1/playbooks/${playbookId}`, {
      body: { title: 'Key edit' },
    });
    expect(patchDenied.statusCode).toBe(403);
    const startersDenied = await callKey(writeKey, 'POST', '/v1/playbooks/starters');
    expect(startersDenied.statusCode).toBe(403);

    // Setup undo is a sign-in action: API keys are refused even though the
    // run from the previous test is in an undoable state.
    expect(injectionRunId).not.toBe('');
    const undoDenied = await callKey(writeKey, 'POST', `/v1/setup/runs/${injectionRunId}/undo`);
    expect(undoDenied.statusCode).toBe(403);

    // Read keys stay read only.
    const readList = await callKey(readKey, 'GET', '/v1/playbooks');
    expect(readList.statusCode).toBe(200);
    const readWrite = await callKey(readKey, 'POST', '/v1/playbooks', {
      body: { key: 'sec-read-denied', title: 'Denied', steps: [{ title: 'x' }] },
      idemKey: `sec-rp-${randomUUID()}`,
    });
    expect(readWrite.statusCode).toBe(403);

    // The contract does allow a write key with object:update to start and
    // tick playbook runs; prove the refusals above are about admin rights,
    // not a blanket key ban.
    const startRes = await callKey(writeKey, 'POST', `/v1/playbooks/${playbookId}/runs`, {
      body: { object_id: objectId },
      idemKey: `sec-pr-${randomUUID()}`,
    });
    expect(startRes.statusCode).toBe(200);
    const runId = dataOf<{ id: string }>(startRes).id;
    const stepRes = await callKey(writeKey, 'PATCH', `/v1/playbook-runs/${runId}/steps/0`, {
      body: { done: true },
    });
    expect(stepRes.statusCode).toBe(200);
    expect(dataOf<{ state: string }>(stepRes).state).toBe('DONE');
  });

  it('hides runs and playbooks from the other tenant at the api', async () => {
    const playbookRes = await h.call(tenantA, 'POST', '/v1/playbooks', {
      body: {
        key: 'sec-iso-playbook',
        title: 'Iso playbook',
        steps: [{ title: 'Look' }],
      },
      idemKey: `sec-ip-${randomUUID()}`,
    });
    expect(playbookRes.statusCode).toBe(200);
    const playbookId = dataOf<{ id: string }>(playbookRes).id;

    const isoImport = await startImport(h, tenantA, secCsv('iso'));
    const runRes = await h.call(tenantA, 'POST', '/v1/setup/runs', {
      body: { import_ids: [isoImport.importId] },
      idemKey: `sec-iso-${randomUUID()}`,
    });
    expect(runRes.statusCode).toBe(200);
    const runId = dataOf<{ id: string }>(runRes).id;

    const foreignRun = await h.call(tenantB, 'GET', `/v1/setup/runs/${runId}`);
    expect(foreignRun.statusCode).toBe(404);
    const foreignPatch = await h.call(tenantB, 'PATCH', `/v1/playbooks/${playbookId}`, {
      body: { title: 'Hijack' },
    });
    expect(foreignPatch.statusCode).toBe(404);
    const foreignList = await h.call(tenantB, 'GET', '/v1/playbooks');
    expect(foreignList.statusCode).toBe(200);
    const keys = dataOf<{ key: string }[]>(foreignList).map((entry) => entry.key);
    expect(keys).not.toContain('sec-iso-playbook');
    expect(keys).not.toContain('sec-key-playbook');
  });
});
