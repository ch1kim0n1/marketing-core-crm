import { describe, expect, it } from 'vitest';

import {
  ALL_CAPABILITIES,
  capabilitiesFromGrants,
  createAuthorizer,
  isCapability,
  PACKAGE_NAME,
} from '../src/index.ts';
import { DomainError, type Capability, type TenantContext } from '@bc/contracts';

describe('@bc/authz', () => {
  it('exposes its package name', () => {
    expect(PACKAGE_NAME).toBe('@bc/authz');
  });
});

describe('isCapability', () => {
  it('accepts canonical capabilities and rejects others', () => {
    expect(isCapability('object:read')).toBe(true);
    expect(isCapability('object:delete')).toBe(false);
    expect(isCapability('*')).toBe(false);
    expect(isCapability('')).toBe(false);
  });
});

describe('ALL_CAPABILITIES', () => {
  it('matches the Capability union without duplicates', () => {
    expect(new Set(ALL_CAPABILITIES).size).toBe(ALL_CAPABILITIES.length);
    for (const capability of ALL_CAPABILITIES) {
      expect(isCapability(capability)).toBe(true);
    }
  });
});

describe('capabilitiesFromGrants', () => {
  it('collects known capabilities and dedupes them', () => {
    const capabilities = capabilitiesFromGrants([
      { capability: 'object:read' },
      { capability: 'object:create' },
      { capability: 'object:read' },
      { capability: 'not:a-capability' },
    ]);
    expect([...capabilities].sort()).toEqual(['object:create', 'object:read']);
  });

  it("expands the '*' wildcard to every capability", () => {
    const capabilities = capabilitiesFromGrants([{ capability: '*' }]);
    expect(capabilities.size).toBe(ALL_CAPABILITIES.length);
    expect(capabilities.has('agent:execute')).toBe(true);
  });

  it('returns an empty set for no grants', () => {
    expect(capabilitiesFromGrants([]).size).toBe(0);
  });
});

function contextWith(capabilities: Capability[]): TenantContext {
  return {
    tenantId: '00000000-0000-0000-0000-000000000001',
    principalId: '00000000-0000-0000-0000-000000000002',
    requestId: 'req-test',
    capabilities: new Set(capabilities),
  };
}

describe('createAuthorizer', () => {
  it('passes when the context holds the capability', () => {
    const authorizer = createAuthorizer();
    const ctx = contextWith(['object:read']);
    expect(() => authorizer.require(ctx, 'object:read', 'contact')).not.toThrow();
  });

  it('throws FORBIDDEN DomainError when the capability is missing', () => {
    const authorizer = createAuthorizer();
    const ctx = contextWith(['object:read']);
    try {
      authorizer.require(ctx, 'object:update', 'contact');
      expect.unreachable('require should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('FORBIDDEN');
    }
  });

  it('throws FORBIDDEN for an empty capability set', () => {
    const authorizer = createAuthorizer();
    expect(() => authorizer.require(contextWith([]), 'audit:read', 'audit_events')).toThrowError(
      DomainError,
    );
  });
});
