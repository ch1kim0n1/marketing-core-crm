// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api.ts', () => ({
  API_MOCK_MODE: true,
  fetchAccessToken: vi.fn(async () => null),
}));

import {
  decodeJwtExpiryMs,
  formatRemaining,
  levelMessage,
  remainingLevel,
  SESSION_EXPIRES_KEY,
  SESSION_WARN_BEFORE_MS,
  sessionExpiryMs,
} from '../src/lib/shell/session.ts';

function jwtWithExp(expSeconds: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `header.${payload}.signature`;
}

describe('decodeJwtExpiryMs', () => {
  it('reads the exp claim without verifying', () => {
    const exp = 1_800_000_000;
    expect(decodeJwtExpiryMs(jwtWithExp(exp))).toBe(exp * 1000);
  });

  it('returns null for malformed tokens', () => {
    expect(decodeJwtExpiryMs('not-a-jwt')).toBeNull();
    expect(decodeJwtExpiryMs('a.!!!.c')).toBeNull();
    expect(decodeJwtExpiryMs('a.b64.c')).toBeNull(); // payload is not JSON
  });
});

describe('formatRemaining', () => {
  it('formats minutes and seconds', () => {
    expect(formatRemaining(4 * 60_000 + 59_000)).toBe('4:59');
    expect(formatRemaining(65_000)).toBe('1:05');
    expect(formatRemaining(0)).toBe('0:00');
    expect(formatRemaining(-5_000)).toBe('0:00');
  });
});

describe('remainingLevel', () => {
  it('maps remaining time to announcement levels', () => {
    expect(remainingLevel(SESSION_WARN_BEFORE_MS + 1)).toBeNull();
    expect(remainingLevel(SESSION_WARN_BEFORE_MS)).toBe(3);
    expect(remainingLevel(120_000)).toBe(2);
    expect(remainingLevel(60_000)).toBe(1);
    expect(remainingLevel(1)).toBe(1);
    expect(remainingLevel(0)).toBe(0);
    expect(remainingLevel(-1)).toBe(0);
  });
});

describe('levelMessage', () => {
  it('has a plain message per level', () => {
    expect(levelMessage(3)).toContain('5 minutes');
    expect(levelMessage(2)).toContain('2 minutes');
    expect(levelMessage(1)).toContain('1 minute');
    expect(levelMessage(0)).toContain('ended');
  });
});

describe('sessionExpiryMs in mock mode', () => {
  it('reads the test-only localStorage key', async () => {
    window.localStorage.removeItem(SESSION_EXPIRES_KEY);
    expect(await sessionExpiryMs()).toBeNull();
    const iso = new Date(Date.now() + 60_000).toISOString();
    window.localStorage.setItem(SESSION_EXPIRES_KEY, iso);
    expect(await sessionExpiryMs()).toBe(Date.parse(iso));
    window.localStorage.setItem(SESSION_EXPIRES_KEY, 'garbage');
    expect(await sessionExpiryMs()).toBeNull();
    window.localStorage.removeItem(SESSION_EXPIRES_KEY);
  });
});
