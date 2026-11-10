// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AUTH_FORCE_KEY,
  getAuthMode,
  getEnvAuthMode,
  oidcClientId,
  oidcIssuer,
} from '../src/lib/auth/config.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  window.localStorage.removeItem(AUTH_FORCE_KEY);
});

describe('getEnvAuthMode', () => {
  it('defaults to mock when the mock API flag is set', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '1');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', '');
    expect(getEnvAuthMode()).toBe('mock');
  });

  it('honours an explicit NEXT_PUBLIC_AUTH_MODE', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '1');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', 'oidc');
    expect(getEnvAuthMode()).toBe('oidc');
  });

  it('uses dev in development without an issuer', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', '');
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', '');
    vi.stubEnv('NODE_ENV', 'development');
    expect(getEnvAuthMode()).toBe('dev');
  });

  it('uses oidc in development when an issuer is configured', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', '');
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'https://idp.example.com');
    vi.stubEnv('NODE_ENV', 'development');
    expect(getEnvAuthMode()).toBe('oidc');
  });

  it('uses oidc outside development without an explicit mode', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', '');
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', '');
    vi.stubEnv('NODE_ENV', 'production');
    expect(getEnvAuthMode()).toBe('oidc');
  });
});

describe('getAuthMode force flag', () => {
  it('upgrades mock API mode to oidc for the Playwright flow', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '1');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', '');
    expect(getAuthMode()).toBe('mock');
    window.localStorage.setItem(AUTH_FORCE_KEY, '1');
    expect(getAuthMode()).toBe('oidc');
  });

  it('ignores other force values', () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '1');
    window.localStorage.setItem(AUTH_FORCE_KEY, 'true');
    expect(getAuthMode()).toBe('mock');
  });
});

describe('oidc config', () => {
  it('defaults the client id to bc-dev', () => {
    vi.stubEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', '');
    expect(oidcClientId()).toBe('bc-dev');
  });

  it('reads the issuer and strips a trailing slash', () => {
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'https://idp.example.com/');
    expect(oidcIssuer()).toBe('https://idp.example.com');
  });
});
