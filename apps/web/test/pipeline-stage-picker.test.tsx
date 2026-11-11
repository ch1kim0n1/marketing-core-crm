// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { PipelineStagePicker } from '../src/components/PipelineStagePicker.tsx';

describe('PipelineStagePicker', () => {
  it('lists stages and reports the picked stage', () => {
    const onPickStage = vi.fn();
    render(
      <PipelineStagePicker
        columns={[
          { key: 'new', name: 'New' },
          { key: 'won', name: 'Won' },
        ]}
        onPickStage={onPickStage}
      />,
    );
    const picker = screen.getByLabelText('Jump to pipeline stage');
    expect(screen.getByRole('option', { name: 'New' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Won' })).toBeInTheDocument();
    fireEvent.change(picker, { target: { value: 'won' } });
    expect(onPickStage).toHaveBeenCalledWith('won');
    expect(picker).toHaveValue('');
  });
});
