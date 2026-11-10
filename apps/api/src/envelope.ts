import { randomUUID } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type DomainErrorCode } from '@bc/contracts';

export interface ErrorDetail {
  readonly path: string;
  readonly reason: string;
}

const STATUS_BY_CODE: Record<DomainErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_IMPORT_STATE: 409,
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
  details?: readonly ErrorDetail[],
) {
  return {
    error: {
      code,
      message,
      request_id: requestId,
      ...(details !== undefined && details.length > 0 ? { details: [...details] } : {}),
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
