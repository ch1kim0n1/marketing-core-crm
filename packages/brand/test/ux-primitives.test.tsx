import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Breadcrumbs,
  ConfirmDialog,
  CopyButton,
  Dialog,
  ErrorPanel,
  InfoTip,
  KbdCombo,
  PageHeader,
  ShortId,
  SkeletonRegion,
  SkeletonRow,
  ToastProvider,
  useToast,
} from '../src/index.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Dialog', () => {
  it('is labelled by its title, closes on Escape and returns focus to the opener', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <>
        <button type="button">opener</button>
        <Dialog open={false} onClose={onClose} title="Rename view">
          <input aria-label="name" />
        </Dialog>
      </>,
    );
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    rerender(
      <>
        <button type="button">opener</button>
        <Dialog open onClose={onClose} title="Rename view">
          <input aria-label="name" />
        </Dialog>
      </>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Rename view', hidden: true });
    expect(dialog).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(
      <>
        <button type="button">opener</button>
        <Dialog open={false} onClose={onClose} title="Rename view" />
      </>,
    );
    expect(document.activeElement).toBe(opener);
  });
});

describe('ConfirmDialog', () => {
  const base = { title: 'Archive contacts', consequence: 'This archives 3 contacts.', confirmLabel: 'Archive 3 contacts' };

  it('shows the consequence and calls confirm and cancel', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ConfirmDialog open onConfirm={onConfirm} onCancel={onCancel} {...base} />);
    expect(screen.getByText('This archives 3 contacts.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Archive 3 contacts', hidden: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it', hidden: true }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('focuses Keep it first when the action is dangerous, and disables confirm while busy', () => {
    render(<ConfirmDialog open tone="danger" busy onConfirm={() => {}} onCancel={() => {}} {...base} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep it', hidden: true }));
    expect(screen.getByRole('button', { name: 'Archive 3 contacts', hidden: true })).toBeDisabled();
  });
});

function ToastDemo({ undo }: { undo?: () => void }) {
  const toast = useToast();
  return (
    <>
      <button type="button" onClick={() => toast.show({ message: 'Moved Retainer', undo })}>
        go
      </button>
      <button type="button" onClick={() => toast.show({ message: 'Failed', tone: 'error' })}>
        fail
      </button>
      <button type="button" onClick={() => [1, 2, 3, 4].forEach((n) => toast.show({ message: `Toast ${n}` }))}>
        many
      </button>
    </>
  );
}

describe('Toast', () => {
  beforeEach(() => vi.useFakeTimers());

  it('runs undo once and removes the toast', () => {
    const undo = vi.fn();
    render(
      <ToastProvider>
        <ToastDemo undo={undo} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('go'));
    expect(screen.getByText('Moved Retainer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Moved Retainer')).not.toBeInTheDocument();
  });

  it('expires after 8 seconds with undo, and pauses while hovered', () => {
    render(
      <ToastProvider>
        <ToastDemo undo={() => {}} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('go'));
    const item = screen.getByText('Moved Retainer').closest('div') as HTMLElement;
    act(() => void vi.advanceTimersByTime(4000));
    fireEvent.mouseEnter(item);
    act(() => void vi.advanceTimersByTime(20000));
    expect(screen.getByText('Moved Retainer')).toBeInTheDocument();
    fireEvent.mouseLeave(item);
    act(() => void vi.advanceTimersByTime(4100));
    expect(screen.queryByText('Moved Retainer')).not.toBeInTheDocument();
  });

  it('announces errors assertively and shows at most three toasts', () => {
    render(
      <ToastProvider>
        <ToastDemo />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('fail'));
    expect(screen.getByText('Failed').closest('[aria-live]')).toHaveAttribute('aria-live', 'assertive');
    fireEvent.click(screen.getByText('many'));
    expect(screen.queryByText('Toast 1')).not.toBeInTheDocument();
    expect(screen.getByText('Toast 4')).toBeInTheDocument();
  });

  it('throws a clear error outside a provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<ToastDemo />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });
});

describe('ErrorPanel', () => {
  it('retries and copies a details block', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const onRetry = vi.fn();
    render(<ErrorPanel message="We could not load contacts." details="request req-123, status 500" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy details' }));
    });
    const text = writeText.mock.calls[0]?.[0] as string;
    expect(text).toContain('We could not load contacts.');
    expect(text).toContain('req-123');
    expect(text).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});

describe('CopyButton and ShortId', () => {
  it('copies and shows Copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<CopyButton value="abc" label="Copy import id" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy import id' }));
    });
    expect(writeText).toHaveBeenCalledWith('abc');
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
  });

  it('uses the textarea fallback when there is no clipboard API', async () => {
    vi.stubGlobal('navigator', {});
    const exec = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    render(<CopyButton value="xyz" label="Copy it" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy it' }));
    });
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('shows the first 8 characters and keeps the full value in the title', () => {
    render(<ShortId value="0123456789abcdef" />);
    const code = screen.getByText('01234567');
    expect(code).toHaveAttribute('title', '0123456789abcdef');
  });
});

describe('Skeleton', () => {
  it('region is a busy status and a row renders cells', () => {
    render(
      <SkeletonRegion>
        <table>
          <tbody>
            <SkeletonRow as="tr" cells={3} />
          </tbody>
        </table>
      </SkeletonRegion>,
    );
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-busy', 'true');
    expect(region).toHaveTextContent('Loading');
    expect(region.querySelectorAll('td')).toHaveLength(3);
  });
});

describe('Breadcrumbs and PageHeader', () => {
  it('marks the last item as the current page and not a link', () => {
    render(<Breadcrumbs items={[{ label: 'Import', href: '/' }, { label: 'contacts.csv' }]} />);
    const current = screen.getByText('contacts.csv');
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current.closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'Import' })).toBeInTheDocument();
  });

  it('collapses the middle when there are more than three items', () => {
    render(
      <Breadcrumbs
        items={[{ label: 'A', href: '/a' }, { label: 'B', href: '/b' }, { label: 'C', href: '/c' }, { label: 'D' }]}
      />,
    );
    expect(screen.getByText('...')).toBeInTheDocument();
    expect(screen.queryByText('B')).not.toBeInTheDocument();
  });

  it('PageHeader renders one h1', () => {
    render(<PageHeader title="Pipeline" breadcrumbs={[{ label: 'Home', href: '/' }, { label: 'Pipeline' }]} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});

describe('InfoTip', () => {
  it('opens on click, closes on Escape and outside click, not on hover', () => {
    render(
      <div>
        <p>outside</p>
        <InfoTip label="mapping">A mapping says which column goes to which field.</InfoTip>
      </div>,
    );
    const button = screen.getByRole('button', { name: 'What is mapping?' });
    fireEvent.mouseEnter(button);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('note')).toHaveTextContent('which column');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    fireEvent.click(button);
    fireEvent.mouseDown(screen.getByText('outside'));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

describe('KbdCombo', () => {
  it('shows Cmd on a Mac and Ctrl elsewhere', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    const { unmount } = render(<KbdCombo keys={['Mod', 'K']} />);
    expect(screen.getByText('Cmd')).toBeInTheDocument();
    unmount();
    vi.stubGlobal('navigator', { platform: 'Win32' });
    render(<KbdCombo keys={['Mod', 'K']} />);
    expect(screen.getByText('Ctrl')).toBeInTheDocument();
  });
});
