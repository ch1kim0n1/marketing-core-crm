import { extractApiError, type ApiErrorInfo } from '../wizard.ts';

// ErrorPanel details line: status, code and request id, whichever the error
// carried. Nothing secret goes in; the values come from the API envelope.
export type ScreenErrorInfo = ApiErrorInfo & { status?: number };

export function errorDetails(info: ScreenErrorInfo): string | undefined {
  const parts: string[] = [];
  if (typeof info.status === 'number') parts.push(`Status ${info.status}`);
  if (info.code && info.code !== 'UNKNOWN') parts.push(`Code ${info.code}`);
  if (info.requestId) parts.push(`Request ${info.requestId}`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

// The message ErrorPanel shows. Falls back to a plain sentence when the API
// gave nothing usable.
export function errorMessage(info: ScreenErrorInfo): string {
  const message = info.message?.trim();
  return message && message !== 'UNKNOWN' ? message : 'Something went wrong. Try again.';
}

// Builds the error object lib functions throw: the extracted envelope fields
// plus the HTTP status when the caller has the response.
export function apiError(error: unknown, status?: number): ScreenErrorInfo {
  return { ...extractApiError(error), ...(typeof status === 'number' ? { status } : {}) };
}

// Reads a thrown query/mutation error into ScreenErrorInfo, keeping the HTTP
// status when the thrower attached it (lib functions attach result.response
// status; extractApiError alone drops it).
export function screenError(error: unknown): ScreenErrorInfo {
  const info = extractApiError(error);
  const status =
    error && typeof error === 'object' && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined;
  return { ...info, ...(typeof status === 'number' ? { status } : {}) };
}
