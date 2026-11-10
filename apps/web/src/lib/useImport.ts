'use client';

import { useRouter } from 'next/navigation';

import { createApi, mutationHeaders, newIdempotencyKey, sha256Hex } from './api.ts';
import { rememberLastImport } from './import/resume.ts';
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
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: { filename: input.filename, size_bytes: input.sizeBytes, sha256 },
  });
  if (created.error || !created.data) {
    return { ok: false, error: extractApiError(created.error) };
  }
  const importId = created.data.data.import_id;
  // A real storage link is an absolute URL: send the file bytes there first. The mock API hands
  // back a relative path and has nothing to receive, so it is skipped.
  const uploadUrl = (created.data.data as { upload_url?: string }).upload_url;
  if (input.file && uploadUrl !== undefined && /^https?:\/\//.test(uploadUrl)) {
    try {
      const sent = await fetch(uploadUrl, { method: 'PUT', body: input.file });
      if (!sent.ok) throw new Error(`storage answered ${sent.status}`);
    } catch {
      return {
        ok: false,
        error: {
          code: 'UPLOAD_FAILED',
          message: 'The file could not be sent to storage. Check your connection and try again.',
        },
      };
    }
  }
  const completed = await api.POST('/v1/imports/{id}/complete-upload', {
    params: {
      path: { id: importId },
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: { sha256 },
  });
  if (completed.error || !completed.data) {
    return { ok: false, error: extractApiError(completed.error) };
  }
  rememberLastImport({ id: importId, filename: input.filename });
  return { ok: true, importId };
}

export function useStartImport() {
  const router = useRouter();
  return {
    startImport,
    goToImport: (importId: string) => router.push(`/imports/${importId}`),
  };
}
