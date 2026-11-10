import { act, render, screen } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppearanceControls, appearanceInitScript, setAppearance, subscribeAppearance, useAppearance } from '../src/index.ts';

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.textSize;
});
afterEach(() => vi.restoreAllMocks());

function Probe() {
  const { theme, textSize } = useAppearance();
  return <p data-testid="p">{theme}-{textSize}</p>;
}

describe('appearance', () => {
  it('sets the data attributes, saves, and keeps every instance and subscriber in sync', () => {
    const seen: string[] = [];
    const off = subscribeAppearance((s) => seen.push(`${s.theme}-${s.textSize}`));
    render(
      <>
        <Probe />
        <AppearanceControls />
      </>,
    );
    fireEvent.click(screen.getByLabelText('Dark'));
    fireEvent.click(screen.getByLabelText('Extra large'));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.textSize).toBe('xlarge');
    expect(screen.getByTestId('p')).toHaveTextContent('dark-xlarge');
    expect(JSON.parse(window.localStorage.getItem('bc.appearance') as string)).toEqual({ theme: 'dark', textSize: 'xlarge' });
    expect(seen).toEqual(['dark-normal', 'dark-xlarge']);
    off();
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    render(<Probe />);
    act(() => void setAppearance({ theme: 'dark' }));
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('the init script applies the stored choice before paint', () => {
    window.localStorage.setItem('bc.appearance', JSON.stringify({ theme: 'dark', textSize: 'large' }));
    new Function(appearanceInitScript)();
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.textSize).toBe('large');
  });
});
