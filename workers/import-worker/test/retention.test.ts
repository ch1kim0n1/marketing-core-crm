import { describe, expect, it } from 'vitest';

import type {
  ArtifactStore,
  RetentionJobStore,
  Uuid,
} from '@bc/contracts';

import { runRetentionOnce, startRetention } from '../src/retention.ts';

// Retention job unit tests (M11a contract section 5). The job store and the
// artifact store are fakes, so call order, counts and failure isolation are
// asserted without a database.

class FakeArtifactStore implements ArtifactStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];

  async createUploadUrl(key: string): Promise<{ url: string; expires_at: string }> {
    return { url: `fake://put/${key}`, expires_at: new Date().toISOString() };
  }

  async createDownloadUrl(key: string): Promise<{ url: string; expires_at: string }> {
    return { url: `fake://get/${key}`, expires_at: new Date().toISOString() };
  }

  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { size: bytes.length };
  }

  async *read(key: string): AsyncIterable<Uint8Array> {
    const bytes = this.objects.get(key);
    if (bytes !== undefined) yield bytes;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes.slice());
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

interface FakeJobs extends RetentionJobStore {
  readonly calls: string[];
  readonly purged: Array<{ tenantId: string; artifactId: string }>;
}

function fakeJobs(overrides: Partial<RetentionJobStore> = {}): FakeJobs {
  const calls: string[] = [];
  const purged: Array<{ tenantId: string; artifactId: string }> = [];
  const artifacts = [
    {
      tenant_id: '00000000-0000-4000-8000-0000000000a1' as Uuid,
      artifact_id: '00000000-0000-4000-8000-0000000000b1' as Uuid,
      storage_key: 'tenant/a/imports/old/raw',
    },
    {
      tenant_id: '00000000-0000-4000-8000-0000000000a1' as Uuid,
      artifact_id: '00000000-0000-4000-8000-0000000000b2' as Uuid,
      storage_key: 'tenant/a/imports/new/raw',
    },
  ];
  return {
    calls,
    purged,
    async dueArtifacts(cutoff: Date, limit: number) {
      calls.push('dueArtifacts');
      void cutoff;
      return artifacts.slice(0, limit);
    },
    async markArtifactPurged(tenantId, artifactId) {
      calls.push('markArtifactPurged');
      purged.push({ tenantId, artifactId });
    },
    async cancelStaleImports(cutoff: Date) {
      calls.push('cancelStaleImports');
      void cutoff;
      return 2;
    },
    async pruneAudit(cutoff: Date) {
      calls.push('pruneAudit');
      void cutoff;
      return 5;
    },
    async purgeDeletedWorkspaces() {
      calls.push('purgeDeletedWorkspaces');
      return 1;
    },
    ...overrides,
  };
}

describe('runRetentionOnce', () => {
  it('runs the contract steps in order and reports counts', async () => {
    const jobs = fakeJobs();
    const store = new FakeArtifactStore();
    await store.put('tenant/a/imports/old/raw', new Uint8Array([1]));
    await store.put('tenant/a/imports/new/raw', new Uint8Array([2]));

    const summary = await runRetentionOnce({
      jobs,
      store,
      uploadDays: 30,
      auditDays: 365,
    });

    expect(summary).toEqual({
      imports_cancelled: 2,
      artifacts_purged: 2,
      artifacts_failed: 0,
      audit_pruned: 5,
      workspaces_purged: 1,
      step_errors: [],
    });
    // Storage delete happens before the purged mark for every artifact.
    expect(store.deleted).toEqual(['tenant/a/imports/old/raw', 'tenant/a/imports/new/raw']);
    expect(jobs.purged.map((row) => row.artifactId)).toEqual([
      '00000000-0000-4000-8000-0000000000b1',
      '00000000-0000-4000-8000-0000000000b2',
    ]);
    // Step order: cancel imports, then artifact batches, then audit, then purge.
    const firstCancel = jobs.calls.indexOf('cancelStaleImports');
    const firstDue = jobs.calls.indexOf('dueArtifacts');
    const firstPrune = jobs.calls.indexOf('pruneAudit');
    const firstPurge = jobs.calls.indexOf('purgeDeletedWorkspaces');
    expect(firstCancel).toBeGreaterThanOrEqual(0);
    expect(firstDue).toBeGreaterThan(firstCancel);
    expect(firstPrune).toBeGreaterThan(firstDue);
    expect(firstPurge).toBeGreaterThan(firstPrune);
  });

  it('continues later steps when one step fails', async () => {
    const jobs = fakeJobs({
      cancelStaleImports: () => Promise.reject(new Error('cancel broke')),
    });
    const store = new FakeArtifactStore();
    await store.put('tenant/a/imports/old/raw', new Uint8Array([1]));

    const summary = await runRetentionOnce({
      jobs,
      store,
      uploadDays: 30,
      auditDays: 365,
      logger: () => {},
    });

    expect(summary.step_errors).toEqual(['cancel_stale_imports']);
    expect(summary.imports_cancelled).toBe(0);
    // Artifacts, audit and workspace steps still ran.
    expect(summary.artifacts_purged).toBe(2);
    expect(summary.audit_pruned).toBe(5);
    expect(summary.workspaces_purged).toBe(1);
    expect(store.objects.has('tenant/a/imports/old/raw')).toBe(false);
  });

  it('keeps artifacts whose storage delete fails and still marks the rest', async () => {
    const jobs = fakeJobs({
      dueArtifacts: () =>
        Promise.resolve([
          {
            tenant_id: '00000000-0000-4000-8000-0000000000a1' as Uuid,
            artifact_id: '00000000-0000-4000-8000-0000000000b1' as Uuid,
            storage_key: 'tenant/a/imports/bad/raw',
          },
          {
            tenant_id: '00000000-0000-4000-8000-0000000000a1' as Uuid,
            artifact_id: '00000000-0000-4000-8000-0000000000b2' as Uuid,
            storage_key: 'tenant/a/imports/good/raw',
          },
        ]),
    });
    const failing = new FakeArtifactStore();
    failing.delete = (key: string) => {
      if (key === 'tenant/a/imports/bad/raw') return Promise.reject(new Error('s3 down'));
      return FakeArtifactStore.prototype.delete.call(failing, key);
    };

    const summary = await runRetentionOnce({
      jobs,
      store: failing,
      uploadDays: 30,
      auditDays: 365,
      logger: () => {},
    });

    expect(summary.artifacts_purged).toBe(1);
    expect(summary.artifacts_failed).toBe(1);
    expect(jobs.purged.map((row) => row.artifactId)).toEqual([
      '00000000-0000-4000-8000-0000000000b2',
    ]);
  });
});

describe('startRetention', () => {
  it('delays the first run by one interval', async () => {
    const jobs = fakeJobs();
    const store = new FakeArtifactStore();
    const handle = startRetention({
      jobs,
      store,
      uploadDays: 30,
      auditDays: 365,
      intervalMs: 50,
    });
    // Nothing has run yet: the first tick waits a full interval.
    expect(jobs.calls).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    handle.stop();
    expect(jobs.calls).toContain('cancelStaleImports');
  });
});
