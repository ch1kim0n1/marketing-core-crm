import { randomUUID } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type DomainErrorCode } from '@bc/contracts';

export interface ErrorDetail {
  readonly path: string;
  readonly reason: string;
}

// Error details are normally an array of {path, reason} entries. The
// crm-endpoints contract (CONTRACTS.md v8) instead specifies object details
// for two cases: error.details.field on deal transition validation and
// error.details.current carrying the current object on a 409 conflict.
export type ErrorDetails = readonly ErrorDetail[] | Record<string, unknown>;

// HTTP error outside the DomainErrorCode set. Used for the 422 responses the
// crm-endpoints contract requires; DomainError codes top out at 409/400.
export class ApiHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: ErrorDetails | undefined;
  constructor(statusCode: number, code: string, message: string, details?: ErrorDetails) {
    super(message);
    this.name = 'ApiHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const STATUS_BY_CODE: Record<DomainErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_IMPORT_STATE: 409,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  NOT_CONFIGURED: 503,
  AI_DISABLED: 403,
};

export function domainErrorStatus(code: DomainErrorCode): number {
  return STATUS_BY_CODE[code];
}

export function successEnvelope<T>(data: T, requestId: string, nextCursor: string | null = null) {
  return { data, meta: { request_id: requestId, next_cursor: nextCursor } };
}

export function errorEnvelope(
  code: string,
  message: string,
  requestId: string,
  details?: ErrorDetails,
) {
  const hasDetails = Array.isArray(details)
    ? details.length > 0
    : details !== undefined && Object.keys(details).length > 0;
  return {
    error: {
      code,
      message,
      request_id: requestId,
      ...(hasDetails ? { details: Array.isArray(details) ? [...details] : details } : {}),
    },
  };
}

export function sendDomainError(
  reply: FastifyReply,
  requestId: string,
  error: DomainError,
): FastifyReply {
  return reply
    .status(domainErrorStatus(error.code))
    .send(errorEnvelope(error.code, error.message, requestId, error.details));
}

// BC-033: accept inbound X-Request-ID matching this pattern, else generate one.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

export function resolveRequestId(request: FastifyRequest): string {
  const incoming = request.headers['x-request-id'];
  if (typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)) {
    return incoming;
  }
  return randomUUID();
}
