// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HoldButton } from './HoldButton';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup(doneText: string | null = null) {
  const onComplete = vi.fn(() => undefined);
  render(
    <HoldButton
      label="Hold to allow once"
      holdMs={1000}
      doneText={doneText}
      onComplete={onComplete}
    />,
  );
  return { onComplete, button: screen.getByRole('button') };
}

const advance = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe('HoldButton', () => {
  it('Enter and Space do nothing', () => {
    const { onComplete, button } = setup();
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyUp(button, { key: 'Enter' });
    fireEvent.keyDown(button, { key: ' ' });
    fireEvent.keyUp(button, { key: ' ' });
    fireEvent.click(button, { detail: 0 });
    advance(5000);
    expect(onComplete).not.toHaveBeenCalled();
    expect(button.getAttribute('data-hold')).toBe('idle');
  });

  it('pointer down for 1000 ms completes once', () => {
    const { onComplete, button } = setup();
    fireEvent.pointerDown(button, { button: 0 });
    expect(button.getAttribute('data-hold')).toBe('holding');
    advance(999);
    expect(onComplete).not.toHaveBeenCalled();
    advance(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    advance(3000);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it.each(['pointerUp', 'pointerLeave', 'pointerCancel'] as const)(
    'pointer %s before 1000 ms snaps back',
    (name) => {
      const { onComplete, button } = setup();
      fireEvent.pointerDown(button, { button: 0 });
      advance(600);
      fireEvent[name](button);
      expect(button.getAttribute('data-hold')).toBe('releasing');
      advance(5000);
      expect(onComplete).not.toHaveBeenCalled();
    },
  );

  it('shows the label, "1 s" and the hint', () => {
    setup();
    expect(screen.getByText('Hold to allow once')).toBeTruthy();
    expect(screen.getByText('1 s')).toBeTruthy();
    expect(screen.getByText('Not available by hotkey or remote')).toBeTruthy();
  });

  it('shows the done text instead of the label', () => {
    setup('Allowed once · sent to upload-fix');
    expect(screen.getByText('Allowed once · sent to upload-fix')).toBeTruthy();
    expect(screen.queryByText('Hold to allow once')).toBeNull();
  });

  it('a done button ignores a pointer hold', () => {
    const { onComplete, button } = setup('Allowed once · sent to upload-fix');
    fireEvent.pointerDown(button, { button: 0 });
    advance(1000);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('a disabled button ignores a pointer hold', () => {
    const onComplete = vi.fn(() => undefined);
    render(
      <HoldButton
        label="Hold to allow once"
        holdMs={1000}
        doneText={null}
        disabled
        onComplete={onComplete}
      />,
    );
    fireEvent.pointerDown(screen.getByRole('button'), { button: 0 });
    advance(1000);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('the right mouse button does not start a hold', () => {
    const { onComplete, button } = setup();
    fireEvent.pointerDown(button, { button: 2 });
    advance(1000);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('losing focus mid-hold snaps back', () => {
    const { onComplete, button } = setup();
    fireEvent.pointerDown(button, { button: 0 });
    advance(500);
    fireEvent.blur(button);
    expect(button.getAttribute('data-hold')).toBe('releasing');
    advance(2000);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('becoming disabled mid-hold cancels the hold', () => {
    const onComplete = vi.fn(() => undefined);
    const props = { label: 'Hold to allow once', holdMs: 1000, doneText: null, onComplete };
    const { rerender } = render(<HoldButton {...props} />);
    fireEvent.pointerDown(screen.getByRole('button'), { button: 0 });
    advance(500);
    rerender(<HoldButton {...props} disabled />);
    advance(2000);
    expect(onComplete).not.toHaveBeenCalled();
    rerender(<HoldButton {...props} />);
    expect(screen.getByRole('button').getAttribute('data-hold')).not.toBe('holding');
  });

  it('snaps back when the action fails, so the user can hold again', async () => {
    vi.useRealTimers();
    const onComplete = vi.fn(() =>
      Promise.resolve({ ok: false as const, message: 'no', waitEnded: false }),
    );
    render(
      <HoldButton label="Hold to allow once" holdMs={20} doneText={null} onComplete={onComplete} />,
    );
    const button = screen.getByRole('button');
    fireEvent.pointerDown(button, { button: 0 });
    await vi.waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(button.getAttribute('data-hold')).toBe('idle');
    });
    fireEvent.pointerDown(button, { button: 0 });
    await vi.waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(2);
    });
  });
});
