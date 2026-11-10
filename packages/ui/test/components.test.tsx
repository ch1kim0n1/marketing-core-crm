import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FileDrop } from '../src/FileDrop.tsx';
import { Stepper } from '../src/Stepper.tsx';
import { MappingTable } from '../src/MappingTable.tsx';
import { EvidenceList } from '../src/EvidenceList.tsx';

describe('Stepper', () => {
  it('marks the current step for assistive tech', () => {
    render(
      <Stepper
        steps={[
          { key: 'a', label: 'Choose', state: 'completed' },
          { key: 'b', label: 'Upload', state: 'current' },
          { key: 'c', label: 'Inspect', state: 'pending' },
        ]}
      />,
    );
    expect(screen.getByText('Upload').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText('Choose').closest('li')).not.toHaveAttribute('aria-current');
  });
});

describe('FileDrop', () => {
  it('calls onFiles with dropped files', () => {
    const onFiles = vi.fn();
    render(<FileDrop onFiles={onFiles} />);
    const zone = screen.getByRole('button', { name: 'Choose files to upload' });
    const file = new File(['a,b'], 'rows.csv', { type: 'text/csv' });
    fireEvent.drop(zone, { dataTransfer: { files: [file] } });
    expect(onFiles).toHaveBeenCalledWith([file]);
  });

  it('opens the picker on Enter', () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    render(<FileDrop onFiles={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Choose files to upload' }), { key: 'Enter' });
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });
});

describe('MappingTable', () => {
  it('highlights unresolved rows', () => {
    render(
      <MappingTable
        caption="contacts columns"
        sourceHeader="Source column"
        targetHeader="Target field"
        rows={[
          { id: '1', source: 'email', target: 'email', status: 'mapped' },
          { id: '2', source: 'mystery', target: 'choose', status: 'unresolved', confidence: 0.4 },
        ]}
      />,
    );
    expect(screen.getByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByText('40%')).toBeInTheDocument();
  });
});

describe('EvidenceList', () => {
  it('renders evidence strings and an empty message', () => {
    const { rerender } = render(<EvidenceList items={['3 of 4 values match']} />);
    expect(screen.getByText('3 of 4 values match')).toBeInTheDocument();
    rerender(<EvidenceList items={[]} emptyMessage="Nothing to show" />);
    expect(screen.getByText('Nothing to show')).toBeInTheDocument();
  });
});
