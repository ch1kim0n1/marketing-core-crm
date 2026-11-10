import { DomainError } from '@bc/contracts';

// Opaque pagination cursor: base64url JSON { c: created_at RFC3339, i: id }.
// Shared by repositories that page by (created_at, id); the comparison
// direction (ASC vs DESC) is chosen by each query.
export interface CursorPosition {
  createdAt: string;
  id: string;
}

export function encodeCursor(position: CursorPosition): string {
  return Buffer.from(JSON.stringify({ c: position.createdAt, i: position.id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): CursorPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  const candidate = parsed as { c?: unknown; i?: unknown };
  if (
    typeof candidate.c !== 'string' ||
    typeof candidate.i !== 'string' ||
    Number.isNaN(Date.parse(candidate.c))
  ) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  return { createdAt: candidate.c, id: candidate.i };
}
