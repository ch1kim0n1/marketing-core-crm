// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  announceTitle,
  PAGE_TITLE_SUFFIX,
  titleForPath,
  usePageTitle,
} from '../src/lib/pageTitle.ts';

describe('titleForPath', () => {
  it('maps every app route', () => {
    expect(titleForPath('/')).toBe('Import');
    expect(titleForPath('/workspace')).toBe('Workspace');
    expect(titleForPath('/pipeline')).toBe('Pipeline');
    expect(titleForPath('/segments')).toBe('Segments');
    expect(titleForPath('/campaigns')).toBe('Campaigns');
    expect(titleForPath('/ask')).toBe('Ask');
    expect(titleForPath('/settings')).toBe('Settings');
    expect(titleForPath('/imports/abc')).toBe('Import');
    expect(titleForPath('/unknown')).toBe('Business Core');
  });
});

describe('usePageTitle', () => {
  it('sets the title with the suffix and restores on unmount', () => {
    document.title = 'Business Core';
    const { unmount } = renderHook(() => usePageTitle('Pipeline'));
    expect(document.title).toBe(`Pipeline${PAGE_TITLE_SUFFIX}`);
    unmount();
    expect(document.title).toBe('Business Core');
  });
});

describe('announceTitle', () => {
  it('strips the app suffix for live announcements', () => {
    expect(announceTitle('Workspace - Business Core')).toBe('Workspace');
    expect(announceTitle('Settings · Business Core')).toBe('Settings');
    expect(announceTitle('Business Core')).toBe('Business Core');
  });
});
