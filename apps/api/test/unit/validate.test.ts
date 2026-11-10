import { describe, expect, it } from 'vitest';
import { DomainError } from '@bc/contracts';

import {
  parseObjectCreate,
  parseObjectPatch,
  parseObjectTypeCreate,
  parseRelationCreate,
  requiredUuidQuery,
} from '../../src/validate.ts';

const TYPE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const THIRD_ID = '33333333-3333-4333-8333-333333333333';

function expectValidationError(fn: () => unknown, path: string): void {
  try {
    fn();
    expect.unreachable('expected validation to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe('VALIDATION_ERROR');
    expect(domainError.details?.some((d) => d.path === path)).toBe(true);
  }
}

describe('parseObjectTypeCreate', () => {
  it('accepts a minimal valid body', () => {
    const result = parseObjectTypeCreate({ key: 'contact', schema_json: { type: 'object' } });
    expect(result).toEqual({ key: 'contact', schema_json: { type: 'object' } });
  });

  it('accepts optional fields and relations arrays', () => {
    const result = parseObjectTypeCreate({
      key: 'contact',
      schema_json: {},
      fields: [{ name: 'email' }],
      relations: [],
    });
    expect(result.key).toBe('contact');
  });

  it('rejects a missing key', () => {
    expectValidationError(() => parseObjectTypeCreate({ schema_json: {} }), 'key');
  });

  it('rejects a non-object schema_json', () => {
    expectValidationError(() => parseObjectTypeCreate({ key: 'x', schema_json: 'nope' }), 'schema_json');
  });

  it('rejects unexpected fields', () => {
    expectValidationError(
      () => parseObjectTypeCreate({ key: 'x', schema_json: {}, bogus: 1 }),
      'bogus',
    );
  });

  it('rejects non-object bodies', () => {
    expectValidationError(() => parseObjectTypeCreate('nope'), 'body');
    expectValidationError(() => parseObjectTypeCreate(null), 'body');
    expectValidationError(() => parseObjectTypeCreate([1, 2]), 'body');
  });
});

describe('parseObjectCreate', () => {
  it('accepts a valid body with source_ref', () => {
    const result = parseObjectCreate({
      type_id: TYPE_ID,
      data: { name: 'Ada' },
      source_ref: { import: 'f01' },
    });
    expect(result.type_id).toBe(TYPE_ID);
    expect(result.data).toEqual({ name: 'Ada' });
    expect(result.source_ref).toEqual({ import: 'f01' });
  });

  it('rejects a missing type_id', () => {
    expectValidationError(() => parseObjectCreate({ data: {} }), 'type_id');
  });

  it('rejects a non-uuid type_id', () => {
    expectValidationError(() => parseObjectCreate({ type_id: 'nope', data: {} }), 'type_id');
  });

  it('rejects array data', () => {
    expectValidationError(() => parseObjectCreate({ type_id: TYPE_ID, data: [] }), 'data');
  });
});

describe('parseObjectPatch', () => {
  it('accepts a valid patch', () => {
    const result = parseObjectPatch({ expected_version: 2, patch: { name: 'Grace' } });
    expect(result.expected_version).toBe(2);
  });

  it('rejects expected_version below 1', () => {
    expectValidationError(() => parseObjectPatch({ expected_version: 0, patch: {} }), 'expected_version');
  });

  it('rejects a missing patch', () => {
    expectValidationError(() => parseObjectPatch({ expected_version: 1 }), 'patch');
  });
});

describe('parseRelationCreate', () => {
  it('accepts valid uuids', () => {
    const result = parseRelationCreate({
      relation_type_id: TYPE_ID,
      source_id: OTHER_ID,
      target_id: THIRD_ID,
    });
    expect(result.source_id).toBe(OTHER_ID);
  });

  it('rejects a missing endpoint', () => {
    expectValidationError(
      () => parseRelationCreate({ relation_type_id: TYPE_ID, source_id: OTHER_ID }),
      'target_id',
    );
  });
});

describe('requiredUuidQuery', () => {
  it('returns the value for a valid uuid', () => {
    expect(requiredUuidQuery(TYPE_ID, 'type_id')).toBe(TYPE_ID);
  });

  it('rejects a missing value', () => {
    expectValidationError(() => requiredUuidQuery(undefined, 'type_id'), 'type_id');
  });

  it('rejects an array value', () => {
    expectValidationError(() => requiredUuidQuery([TYPE_ID], 'type_id'), 'type_id');
  });
});
