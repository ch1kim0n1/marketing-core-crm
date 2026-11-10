'use client';

import { useRouter } from 'next/navigation';

import { createApi, idempotencyKey, sha256Hex, workspaceHeaders } from './api.ts';
import { extractApiError, type ApiErrorInfo } from './wizard.ts';

export type StartImportInput = {
  filename: string;
  sizeBytes: number;
  sha256?: string;
  file?: File;
};

export type StartImportResult =
  | { ok: true; importId: string }
  | { ok: false; error: ApiErrorInfo };

export async function startImport(input: StartImportInput): Promise<StartImportResult> {
  const api = createApi();
  const sha256 = input.sha256 ?? (input.file ? await sha256Hex(input.file) : '0'.repeat(64));
  const created = await api.POST('/v1/imports', {
    params: {
      header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
    },
    body: { filename: input.filename, size_bytes: input.sizeBytes, sha256 },
  });
  if (created.error || !created.data) {
    return { ok: false, error: extractApiError(created.error) };
  }
  const importId = created.data.data.import_id;
  const completed = await api.POST('/v1/imports/{id}/complete-upload', {
    params: {
      path: { id: importId },
      header: { ...workspaceHeaders(), 'Idempotency-Key': idempotencyKey() },
    },
    body: { sha256 },
  });
  if (completed.error || !completed.data) {
    return { ok: false, error: extractApiError(completed.error) };
  }
  return { ok: true, importId };
}

export function useStartImport() {
  const router = useRouter();
  return {
    startImport,
    goToImport: (importId: string) => router.push(`/imports/${importId}`),
  };
}
