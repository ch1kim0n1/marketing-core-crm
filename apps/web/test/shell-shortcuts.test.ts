import { describe, expect, it, vi } from 'vitest';

import {
  CHORD_TIMEOUT_MS,
  createChordMatcher,
  isEditableTarget,
  SHORTCUTS,
  shortcutsInGroup,
} from '../src/lib/shell/shortcuts.ts';

describe('shortcut registry', () => {
  it('has no duplicate ids', () => {
    const ids = SHORTCUTS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has no duplicate chord sequences', () => {
    const chords = SHORTCUTS.map((entry) => entry.chord?.join('')).filter(Boolean);
    expect(new Set(chords).size).toBe(chords.length);
  });

  it('covers every nav page with a go-to chord', () => {
    const hrefs = shortcutsInGroup('go').map((entry) => entry.href);
    expect(hrefs).toEqual(
      expect.arrayContaining(['/workspace', '/pipeline', '/segments', '/campaigns', '/ask', '/']),
    );
  });
});

describe('createChordMatcher', () => {
  it('matches a two-key chord', () => {
    const matcher = createChordMatcher();
    expect(matcher.feed('g')).toBeNull();
    const match = matcher.feed('p');
    expect(match?.id).toBe('go-pipeline');
    expect(match?.href).toBe('/pipeline');
  });

  it('is case-insensitive', () => {
    const matcher = createChordMatcher();
    matcher.feed('G');
    expect(matcher.feed('W')?.id).toBe('go-workspace');
  });

  it('expires a pending chord after the timeout', () => {
    vi.useFakeTimers();
    try {
      const matcher = createChordMatcher(CHORD_TIMEOUT_MS);
      matcher.feed('g');
      vi.advanceTimersByTime(CHORD_TIMEOUT_MS + 1);
      expect(matcher.feed('p')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resets when the second key starts a different chord', () => {
    const matcher = createChordMatcher();
    matcher.feed('g');
    matcher.feed('x');
    expect(matcher.feed('p')).toBeNull();
  });

  it('returns null for keys that start no chord', () => {
    const matcher = createChordMatcher();
    expect(matcher.feed('z')).toBeNull();
    expect(matcher.feed('Enter')).toBeNull();
  });
});

describe('isEditableTarget', () => {
  it('detects form fields', () => {
    document.body.innerHTML = `
      <input id="i" /><textarea id="t"></textarea><select id="s"></select>
      <div id="d" contenteditable="true"></div><div id="p"></div>`;
    expect(isEditableTarget(document.getElementById('i'))).toBe(true);
    expect(isEditableTarget(document.getElementById('t'))).toBe(true);
    expect(isEditableTarget(document.getElementById('s'))).toBe(true);
    expect(isEditableTarget(document.getElementById('d'))).toBe(true);
    expect(isEditableTarget(document.getElementById('p'))).toBe(false);
    expect(isEditableTarget(document.body)).toBe(false);
  });
});
