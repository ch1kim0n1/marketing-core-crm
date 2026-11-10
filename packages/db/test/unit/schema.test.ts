import { describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';

import { createSchemaValidator } from '../../src/schema.ts';

const CONTACT_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    external_id: { type: 'string', maxLength: 256 },
    name: { type: 'string', minLength: 1, maxLength: 512 },
    email: { type: 'string', maxLength: 320 },
    expected_close: { type: 'string', format: 'date' },
  },
};

describe('createSchemaValidator', () => {
  const validator = createSchemaValidator();

  it('accepts data that satisfies the schema', () => {
    expect(() =>
      validator.validateData(CONTACT_SCHEMA, { name: 'Ada', email: 'ada@example.com' }),
    ).not.toThrow();
  });

  it('rejects missing required fields with path details', () => {
    try {
      validator.validateData(CONTACT_SCHEMA, { email: 'x@example.com' });
      expect.unreachable('validateData should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const domainError = error as DomainError;
      expect(domainError.code).toBe('VALIDATION_ERROR');
      expect(domainError.details?.length).toBeGreaterThan(0);
    }
  });

  it('rejects additional properties when the schema forbids them', () => {
    expect(() =>
      validator.validateData(CONTACT_SCHEMA, { name: 'Ada', surprise: true }),
    ).toThrowError(DomainError);
  });

  it('rejects wrong primitive types', () => {
    expect(() => validator.validateData(CONTACT_SCHEMA, { name: 42 })).toThrowError(DomainError);
  });

  it('enforces string formats when ajv-formats is loaded', () => {
    expect(() =>
      validator.validateData(CONTACT_SCHEMA, { name: 'Ada', expected_close: 'not-a-date' }),
    ).toThrowError(DomainError);
    expect(() =>
      validator.validateData(CONTACT_SCHEMA, { name: 'Ada', expected_close: '2026-11-09' }),
    ).not.toThrow();
  });

  it('throws VALIDATION_ERROR for a schema that does not compile', () => {
    expect(() =>
      validator.assertSchemaCompiles({ type: 'not-a-real-type' }),
    ).toThrowError(DomainError);
  });
});
