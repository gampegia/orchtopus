// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialClientState } from '../../shared/client-state';
import { useAppStore } from '../state/store';
import { QuitSheet, QuitSheetHost, type QuitPreload } from './QuitSheet';

afterEach(cleanup);

const SECOND_SENTENCE =
  'Sessions keep running. If Orchtopus stays closed, permission prompts move to the terminal when their wait ends, and dangerous commands stay parked.';

function renderSheet(count: number | null) {
  const onStay = vi.fn();
  const onQuit = vi.fn();
  render(<QuitSheet count={count} onStay={onStay} onQuit={onQuit} />);
  return { onStay, onQuit };
}

const stayButton = (): HTMLElement => screen.getByRole('button', { name: /^Stay/ });
const quitButton = (): HTMLElement => screen.getByRole('button', { name: /Quit anyway/ });

describe('QuitSheet text', () => {
  it('says how many cases wait', () => {
    renderSheet(2);
    expect(screen.getByText(`2 cases wait. ${SECOND_SENTENCE}`)).toBeTruthy();
  });

  it('says "1 case waits." for one', () => {
    renderSheet(1);
    expect(screen.getByText(`1 case waits. ${SECOND_SENTENCE}`)).toBeTruthy();
  });

  it('says it cannot tell when the count is not known', () => {
    renderSheet(null);
    expect(
      screen.getByText(`Orchtopus cannot tell yet how many cases wait. ${SECOND_SENTENCE}`),
    ).toBeTruthy();
  });
});

describe('QuitSheet buttons', () => {
  it('gives Stay the focus and makes it the primary button', async () => {
    renderSheet(2);
    await waitFor(() => {
      expect(document.activeElement).toBe(stayButton());
    });
    expect(stayButton().className).toContain('primary');
    expect(quitButton().className).not.toContain('primary');
  });

  it('stays on Enter', async () => {
    const { onStay, onQuit } = renderSheet(2);
    await waitFor(() => {
      expect(document.activeElement).toBe(stayButton());
    });
    fireEvent.keyDown(stayButton(), { key: 'Enter' });
    expect(onStay).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();
  });

  it('stays on Esc', async () => {
    const { onStay, onQuit } = renderSheet(2);
    await waitFor(() => {
      expect(document.activeElement).toBe(stayButton());
    });
    fireEvent.keyDown(stayButton(), { key: 'Escape' });
    expect(onStay).toHaveBeenCalledTimes(1);
    expect(onQuit).not.toHaveBeenCalled();
  });

  it('does not stay when Enter is pressed on Quit anyway', () => {
    const { onStay } = renderSheet(2);
    fireEvent.keyDown(quitButton(), { key: 'Enter' });
    expect(onStay).not.toHaveBeenCalled();
  });

  it('quits only on Quit anyway', () => {
    const { onStay, onQuit } = renderSheet(2);
    fireEvent.click(quitButton());
    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(onStay).not.toHaveBeenCalled();
  });
});

function fakePreload() {
  let callback: (() => void) | null = null;
  const preload = {
    onQuitRequested: vi.fn((cb: () => void) => {
      callback = cb;
      return () => {
        callback = null;
      };
    }),
    answerQuit: vi.fn(() => Promise.resolve()),
    quitSheetShown: vi.fn(() => Promise.resolve()),
  } satisfies QuitPreload;
  return {
    preload,
    request: () => {
      act(() => {
        callback?.();
      });
    },
  };
}

function setCount(known: boolean, count: number, ready = true): void {
  act(() => {
    useAppStore.setState({
      connection: 'connected',
      state: { ...initialClientState(), ready, needsYou: { known, count } },
    });
  });
}

describe('QuitSheetHost', () => {
  beforeEach(() => {
    useAppStore.setState({ connection: 'connected', state: initialClientState() });
  });

  it('answers quit without a sheet when no case is known to wait', () => {
    setCount(true, 0);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    expect(preload.answerQuit).toHaveBeenCalledWith('quit');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the sheet with the count and tells main it is on screen', async () => {
    setCount(true, 2);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.getByText(/^2 cases wait\./)).toBeTruthy();
    expect(preload.quitSheetShown).toHaveBeenCalledTimes(1);
    expect(preload.answerQuit).not.toHaveBeenCalled();
  });

  it('shows the sheet for an unknown count, never answering quit by itself', async () => {
    setCount(true, 0, false);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    expect(await screen.findByText(/^Orchtopus cannot tell yet/)).toBeTruthy();
    expect(preload.answerQuit).not.toHaveBeenCalled();
  });

  it('keeps one sheet and says it is on screen again when main asks a second time', async () => {
    setCount(true, 2);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    await screen.findByRole('dialog');
    request();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(preload.quitSheetShown).toHaveBeenCalledTimes(2);
    expect(preload.answerQuit).not.toHaveBeenCalled();
  });

  it('reads the count live while the sheet is open', async () => {
    setCount(true, 2);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    expect(await screen.findByText(/^2 cases wait./)).toBeTruthy();
    setCount(true, 1);
    expect(await screen.findByText(/^1 case waits./)).toBeTruthy();
    setCount(true, 0);
    expect(await screen.findByText(/^No case waits. Sessions keep running./)).toBeTruthy();
    setCount(true, 3, false);
    expect(await screen.findByText(/^Orchtopus cannot tell yet/)).toBeTruthy();
  });

  it('answers stay and closes the sheet', async () => {
    setCount(true, 1);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    fireEvent.click(await screen.findByRole('button', { name: /^Stay/ }));
    expect(preload.answerQuit).toHaveBeenCalledWith('stay');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('answers quit on Quit anyway', async () => {
    setCount(true, 3);
    const { preload, request } = fakePreload();
    render(<QuitSheetHost preload={preload} />);
    request();
    fireEvent.click(await screen.findByRole('button', { name: /Quit anyway/ }));
    expect(preload.answerQuit).toHaveBeenCalledWith('quit');
  });
});
