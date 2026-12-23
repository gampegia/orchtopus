// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WAIT_ENDED_TEXT, type CaseView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { ApiRequestError } from '../api/client';
import { createCaseActions, type CaseActions } from '../cases/case-actions';
import { caseFixture, FIXTURE_NOW } from '../test-helpers/case-fixtures';
import { createFakeApi } from '../test-helpers/fake-api';
import { CaseCard } from './CaseCard';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const ok = Promise.resolve({ ok: true as const });

function fakeActions() {
  const actions = {
    decide: vi.fn(() => ok),
    sendAgain: vi.fn(() => ok),
    openTerminal: vi.fn(),
    stopSession: vi.fn(() => ok),
  } satisfies CaseActions;
  return actions;
}

function renderCard(view: CaseView, actions: CaseActions = fakeActions(), readOnly = false) {
  render(<CaseCard view={view} now={FIXTURE_NOW} actions={actions} readOnly={readOnly} />);
  return screen.getByRole('article');
}

const button = (name: RegExp | string): HTMLElement => screen.getByRole('button', { name });
const queryButton = (name: RegExp | string): HTMLElement | null =>
  screen.queryByRole('button', { name });

describe('kinds', () => {
  it.each<[CaseKind, string]>([
    ['permission', 'Permission'],
    ['question', 'Question'],
    ['danger', 'Danger'],
    ['auto-block', 'Blocked by auto mode'],
    ['auto-paused', 'Auto mode may be paused'],
    ['stalled', 'Stalled'],
  ])('%s shows "%s" next to its lamp', (kind, label) => {
    const card = renderCard(caseFixture(kind));
    const word = card.querySelector('.state-word');
    expect(word?.textContent).toBe(label);
    expect(word?.querySelector('.lamp, [data-lamp="alert"]')).not.toBeNull();
    expect(card.querySelector('.lamp.ring') !== null).toBe(kind === 'auto-paused');
  });

  it('shows session, project and cwd on every card', () => {
    renderCard(caseFixture('permission'));
    expect(screen.getByText('upload-fix')).toBeTruthy();
    expect(screen.getByText('acme-app')).toBeTruthy();
    expect(screen.getByText('C:\\work\\acme-app')).toBeTruthy();
  });
});

describe('keys', () => {
  it('Enter on a permission card fires Allow once', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('permission'), actions);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).toHaveBeenCalledWith('case-permission', { kind: 'allow' });
  });

  it('Enter on a danger card fires nothing', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('danger'), actions);
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(button(/Hold to allow once/), { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
    expect(actions.sendAgain).not.toHaveBeenCalled();
  });

  it('Enter on a focused Deny button does not also allow', () => {
    const actions = fakeActions();
    renderCard(caseFixture('permission'), actions);
    fireEvent.keyDown(button(/^Deny/), { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
  });

  it('Esc opens the deny row; Enter there sends keep going; Esc closes the row', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('permission'), actions);
    fireEvent.keyDown(card, { key: 'Escape' });
    const note = screen.getByLabelText('Note for Claude (optional)');
    expect(queryButton(/Allow once/)).toBeNull();
    fireEvent.keyDown(note, { key: 'Enter' });
    // The empty note stays '' here; createCaseActions turns it into null.
    expect(actions.decide).toHaveBeenCalledWith('case-permission', {
      kind: 'deny',
      note: '',
      stop: false,
    });
  });

  it('Esc closes the deny row again', () => {
    const card = renderCard(caseFixture('permission'));
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.keyDown(screen.getByLabelText('Note for Claude (optional)'), { key: 'Escape' });
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
    expect(queryButton(/Allow once/)).not.toBeNull();
  });

  it('Deny and stop sends stop: true, and the note goes along', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('danger'), actions);
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.change(screen.getByLabelText('Note for Claude (optional)'), {
      target: { value: 'use a safer command' },
    });
    fireEvent.click(button('Deny and stop'));
    expect(actions.decide).toHaveBeenCalledWith('case-danger', {
      kind: 'deny',
      note: 'use a safer command',
      stop: true,
    });
  });

  it('ignores keys while focus sits in a textarea, an input or the terminal', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('permission'), actions);
    const textarea = card.appendChild(document.createElement('textarea'));
    const input = card.appendChild(document.createElement('input'));
    const select = card.appendChild(document.createElement('select'));
    const editable = card.appendChild(document.createElement('div'));
    editable.setAttribute('contenteditable', 'true');
    const xterm = card.appendChild(document.createElement('div'));
    xterm.className = 'xterm';
    const inner = xterm.appendChild(document.createElement('span'));
    for (const target of [textarea, input, select, editable, inner]) {
      fireEvent.keyDown(target, { key: 'Enter' });
      fireEvent.keyDown(target, { key: 'Escape' });
    }
    expect(actions.decide).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
  });

  it('auto-block: Enter allows once, Esc dismisses', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('auto-block'), actions);
    expect(button('Dismiss')).toBeTruthy();
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).toHaveBeenLastCalledWith('case-auto-block', { kind: 'allow' });
    cleanup();
    const again = renderCard(caseFixture('auto-block'), actions);
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(actions.decide).toHaveBeenLastCalledWith('case-auto-block', { kind: 'dismiss' });
  });

  it('auto-paused shows Got it, which dismisses', () => {
    const actions = fakeActions();
    renderCard(caseFixture('auto-paused'), actions);
    fireEvent.click(button(/Got it/));
    expect(actions.decide).toHaveBeenCalledWith('case-auto-paused', { kind: 'dismiss' });
  });
});

describe('Always allow', () => {
  it('shows the rule on a permission card and sends it', () => {
    const actions = fakeActions();
    renderCard(caseFixture('permission'), actions);
    expect(screen.getByText('Bash(npm install:*)')).toBeTruthy();
    fireEvent.click(button('Always allow in this project'));
    expect(actions.decide).toHaveBeenCalledWith('case-permission', {
      kind: 'allow-always',
      rule: 'Bash(npm install:*)',
    });
  });

  it('is hidden on danger and question cards, and explains a refusal', () => {
    renderCard(caseFixture('danger', { suggestedRule: 'Bash(git push:*)' }));
    expect(queryButton('Always allow in this project')).toBeNull();
    cleanup();
    renderCard(caseFixture('permission', { alwaysAllowRefusal: 'The command holds a secret.' }));
    expect(queryButton('Always allow in this project')).toBeNull();
    expect(screen.getByText('The command holds a secret.')).toBeTruthy();
  });
});

describe('question card', () => {
  const two = caseFixture('question', {
    questions: [
      {
        question: 'Do you prefer red or blue?',
        header: 'Color',
        options: [
          { label: 'Red', description: 'Choose red' },
          { label: 'Blue', description: 'Choose blue' },
        ],
        multiSelect: false,
      },
      {
        question: 'Which toppings?',
        header: 'Toppings',
        options: [
          { label: 'Cheese', description: '' },
          { label: 'Olives', description: '' },
        ],
        multiSelect: true,
      },
    ],
  });

  it('number keys pick options; Send answer waits for every question', () => {
    const actions = fakeActions();
    const card = renderCard(two, actions);
    const send = button(/Send answer/) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(card, { key: '2' });
    expect(button(/Blue/).getAttribute('aria-pressed')).toBe('true');
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(card, { key: '1' });
    fireEvent.keyDown(card, { key: '2' });
    expect(send.disabled).toBe(false);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).toHaveBeenCalledWith('case-question', {
      kind: 'answer',
      answers: {
        'Do you prefer red or blue?': 'Blue',
        'Which toppings?': 'Cheese, Olives',
      },
    });
  });

  it('Enter does nothing while an answer is missing', () => {
    const actions = fakeActions();
    const card = renderCard(two, actions);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
  });

  it('Other text counts as an answer and number keys type into it', () => {
    const actions = fakeActions();
    const card = renderCard(caseFixture('question'), actions);
    const other = screen.getByLabelText(/Other answer/);
    fireEvent.keyDown(other, { key: '1' });
    expect(button(/Red/).getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(other, { target: { value: 'green' } });
    expect((button(/Send answer/) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).toHaveBeenCalledWith('case-question', {
      kind: 'answer',
      answers: { 'Do you prefer red or blue?': 'green' },
    });
  });

  it('a text question shows the last message and Open terminal, no Send answer', () => {
    const actions = fakeActions();
    renderCard(
      caseFixture('question', {
        questions: null,
        lastAssistantMessage: 'Which branch should I use?',
      }),
      actions,
    );
    expect(screen.getByText('Which branch should I use?')).toBeTruthy();
    expect(queryButton(/Send answer/)).toBeNull();
    fireEvent.click(button(/Open terminal/));
    expect(actions.openTerminal).toHaveBeenCalledWith('session-1');
  });
});

describe('terminal and stalled', () => {
  it('stalled and terminal-only cards show Open terminal', () => {
    const actions = fakeActions();
    renderCard(caseFixture('stalled'), actions);
    expect(screen.getByText('Busy, no activity for 12 min')).toBeTruthy();
    fireEvent.click(button(/Open terminal/));
    expect(actions.openTerminal).toHaveBeenCalledTimes(1);
    fireEvent.click(button('Stop session'));
    expect(actions.stopSession).toHaveBeenCalledWith('session-1');
    cleanup();
    renderCard(caseFixture('permission', { terminalOnly: true }), actions);
    expect(queryButton(/Open terminal/)).not.toBeNull();
    expect(queryButton(/Allow once/)).toBeNull();
    expect(queryButton(/^Deny/)).toBeNull();
  });
});

describe('danger hold', () => {
  const expired = (overrides: Partial<CaseView> = {}): CaseView =>
    caseFixture('danger', {
      state: 'decided',
      deliveryState: 'delivered',
      release: { state: 'expired', expiresAt: new Date(FIXTURE_NOW - 1).toISOString() },
      ...overrides,
    });

  it('an expired release after a delivery shows Hold again, a new hold', () => {
    vi.useFakeTimers();
    const actions = fakeActions();
    renderCard(expired(), actions);
    expect(screen.getByText('Not used within 5 min. Hold again.')).toBeTruthy();
    fireEvent.pointerDown(button(/Hold again/), { button: 0 });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(actions.decide).toHaveBeenCalledWith('case-danger', { kind: 'allow' }, 1000);
  });

  it('while the delivery was dropped by a restart only Send again shows, as a hold', () => {
    vi.useFakeTimers();
    const actions = fakeActions();
    renderCard(expired({ deliveryState: 'not-delivered-restart' }), actions);
    expect(screen.getByText('Not delivered')).toBeTruthy();
    expect(queryButton(/Hold again/)).toBeNull();
    expect(queryButton(/^Deny/)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.pointerDown(button(/Send again/), { button: 0 });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(actions.sendAgain).toHaveBeenCalledWith('case-danger', 1000);
    expect(actions.decide).not.toHaveBeenCalled();
  });

  it('Send again is a plain button on a case that is not dangerous', () => {
    const actions = fakeActions();
    renderCard(
      caseFixture('permission', { state: 'decided', deliveryState: 'not-delivered-restart' }),
      actions,
    );
    fireEvent.click(button(/Send again/));
    expect(actions.sendAgain).toHaveBeenCalledWith('case-permission');
    expect(screen.queryByText('Not available by hotkey or remote')).toBeNull();
  });

  it('holds for 1000 ms to allow, and shows the done text after success', async () => {
    vi.useFakeTimers();
    const actions = fakeActions();
    renderCard(caseFixture('danger'), actions);
    expect(screen.getByText('Paused until you decide')).toBeTruthy();
    fireEvent.pointerDown(button(/Hold to allow once/), { button: 0 });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(actions.decide).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
      await ok;
    });
    expect(actions.decide).toHaveBeenCalledWith('case-danger', { kind: 'allow' }, 1000);
    expect(screen.getByText('Allowed once · sent to upload-fix')).toBeTruthy();
  });

  it('the hold works while the blast radius is pending', () => {
    vi.useFakeTimers();
    const actions = fakeActions();
    renderCard(
      caseFixture('danger', {
        blastRadius: { status: 'pending', summary: null, atLeast: false, reason: null },
      }),
      actions,
    );
    expect(screen.getByText('Checking what it touches')).toBeTruthy();
    fireEvent.pointerDown(button(/Hold to allow once/), { button: 0 });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(actions.decide).toHaveBeenCalledTimes(1);
  });

  it('an unavailable blast radius shows its reason, never 0', () => {
    const card = renderCard(
      caseFixture('danger', {
        blastRadius: {
          status: 'unavailable',
          summary: null,
          atLeast: false,
          reason: 'The folder is not a git repository.',
        },
      }),
    );
    expect(card.textContent).toContain('Not available: The folder is not a git repository.');
  });

  it('shows the lock hint next to the hold button', () => {
    renderCard(caseFixture('danger'));
    expect(screen.getByText('Not available by hotkey or remote')).toBeTruthy();
    expect(screen.getByText('1 s')).toBeTruthy();
  });

  it('not-delivered-terminal shows its text and no button', () => {
    renderCard(
      caseFixture('permission', { state: 'decided', deliveryState: 'not-delivered-terminal' }),
    );
    expect(screen.getByText('Not delivered: the terminal answered first')).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});

describe('shown facts', () => {
  it('auto-block shows its category in words', () => {
    renderCard(caseFixture('auto-block'));
    expect(screen.getByText('Category: Sensitive Information Leakage')).toBeTruthy();
  });

  it('auto-paused shows its limits and what Got it does', () => {
    renderCard(caseFixture('auto-paused'));
    expect(screen.getByText('3 blocked in a row, 5 in total')).toBeTruthy();
    expect(screen.getByText('Allowing one turns auto mode back on')).toBeTruthy();
  });

  it('stalled shows the last event and the open tool call', () => {
    renderCard(caseFixture('stalled'));
    expect(screen.getByText('Last event: PostToolUse')).toBeTruthy();
    expect(screen.getByText('Open tool call: Bash')).toBeTruthy();
  });

  it('the command box is a focusable region and Enter there fires nothing on a danger card', () => {
    const actions = fakeActions();
    renderCard(caseFixture('danger'), actions);
    const region = screen.getByRole('region', { name: 'Command' });
    expect(region.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(region, { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
  });

  it('the title carries the full text as a tooltip', () => {
    renderCard(caseFixture('permission', { title: 'Run \u202Ea command' }));
    expect(screen.getByRole('heading').getAttribute('title')).toBe('Run ⟨U+202E⟩a command');
  });
});

describe('after a decision', () => {
  it('a later Hold again still works once the release has expired (ruling C4)', async () => {
    vi.useFakeTimers();
    const actions = fakeActions();
    const { rerender } = render(
      <CaseCard view={caseFixture('danger')} now={FIXTURE_NOW} actions={actions} />,
    );
    fireEvent.pointerDown(button(/Hold to allow once/), { button: 0 });
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await ok;
    });
    expect(actions.decide).toHaveBeenCalledTimes(1);
    const decided = caseFixture('danger', {
      state: 'decided',
      deliveryState: 'delivered',
      release: { state: 'created', expiresAt: new Date(FIXTURE_NOW + 300_000).toISOString() },
    });
    rerender(<CaseCard view={decided} now={FIXTURE_NOW} actions={actions} />);
    const expired = { ...decided, release: { state: 'expired' as const, expiresAt: null } };
    rerender(<CaseCard view={expired} now={FIXTURE_NOW} actions={actions} />);
    const again = button(/Hold again/) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    expect(again.getAttribute('data-hold')).toBe('idle');
    fireEvent.pointerDown(again, { button: 0 });
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await ok;
    });
    expect(actions.decide).toHaveBeenCalledTimes(2);
    expect(actions.decide).toHaveBeenLastCalledWith('case-danger', { kind: 'allow' }, 1000);
  });

  it('keys do nothing while an answer is being sent', () => {
    const actions = fakeActions();
    actions.decide.mockReturnValue(new Promise(() => undefined));
    const card = renderCard(caseFixture('permission'), actions);
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'Escape' });
    expect(actions.decide).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
  });

  it('closing the deny row returns focus to the card', () => {
    const card = renderCard(caseFixture('permission'));
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.keyDown(screen.getByLabelText('Note for Claude (optional)'), { key: 'Escape' });
    expect(document.activeElement).toBe(card);
  });
});

describe('readOnly, errors and hidden characters', () => {
  it('readOnly shows facts and the closed text, no actions and no keys', () => {
    const actions = fakeActions();
    const card = renderCard(
      caseFixture('permission', {
        state: 'closed-elsewhere',
        closedText: 'Allowed in the terminal',
        closedAt: new Date(FIXTURE_NOW).toISOString(),
      }),
      actions,
      true,
    );
    expect(screen.getByText('Allowed in the terminal')).toBeTruthy();
    expect(screen.getByText('upload-fix')).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
  });

  it('a readOnly open card has no actions either', () => {
    renderCard(caseFixture('permission'), fakeActions(), true);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('shows hidden characters as markers on the command, description and question', () => {
    renderCard(
      caseFixture('permission', {
        command: 'echo \u202Ehello',
        description: 'Prints \u200Bgreeting',
        hiddenCharCount: 2,
      }),
    );
    expect(screen.getByText('echo ⟨U+202E⟩hello')).toBeTruthy();
    expect(screen.getByText('Prints ⟨U+200B⟩greeting')).toBeTruthy();
    expect(screen.getByText('Contains 2 hidden characters')).toBeTruthy();
    cleanup();
    renderCard(
      caseFixture('question', {
        questions: [
          {
            question: 'Pick\u202E one',
            header: 'Pick',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      }),
    );
    expect(screen.getByText(/Pick⟨U\+202E⟩ one/)).toBeTruthy();
  });

  it('shows the fact chips', () => {
    renderCard(
      caseFixture('danger', {
        outsideWorktree: true,
        identicalCount: 2,
        shellFlags: { sandboxOff: true, background: true },
      }),
    );
    for (const text of ['Asked 2 times', 'Outside worktree', 'Sandbox off', 'Runs in background']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
  });

  it('shows "Already answered in the terminal" after a 409', async () => {
    const api = createFakeApi();
    api.reply('/v1/cases/case-permission/decision', new ApiRequestError(409, 'conflict'));
    const actions = createCaseActions(api.client, { openTerminal: vi.fn() });
    renderCard(caseFixture('permission'), actions);
    await act(async () => {
      fireEvent.click(button(/Allow once/));
      await Promise.resolve();
    });
    expect((await screen.findByRole('alert')).textContent).toBe('Already answered in the terminal');
    expect(
      within(screen.getByRole('article')).getByRole('button', { name: /Allow once/ }),
    ).toBeTruthy();
  });
});

describe('a wait that ended before the answer (A7)', () => {
  /** A card whose decisions the server refuses with 409 wait-ended. */
  function renderLate(view: CaseView) {
    const api = createFakeApi();
    const body = { error: WAIT_ENDED_TEXT, code: 'wait-ended' };
    api.reply(
      `/v1/cases/${view.id}/decision`,
      new ApiRequestError(409, WAIT_ENDED_TEXT, undefined, body),
    );
    const openTerminal = vi.fn();
    const actions = createCaseActions(api.client, { openTerminal });
    const show = (next: CaseView) => <CaseCard view={next} now={FIXTURE_NOW} actions={actions} />;
    const { rerender } = render(show(view));
    return {
      api,
      openTerminal,
      card: screen.getByRole('article'),
      update: (next: CaseView) => {
        rerender(show(next));
      },
    };
  }

  it('a 409 wait-ended shows the line and Open terminal', async () => {
    const { api, card, openTerminal } = renderLate(caseFixture('permission'));
    fireEvent.click(button(/Allow once/));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The wait ended before your answer arrived. Answer in the terminal.',
    );
    expect(card.querySelector('.case-wait')?.textContent).toBe('Answer in the terminal');
    expect(within(card).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(button(/^Open terminal/));
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(openTerminal).toHaveBeenCalledTimes(2);
    expect(api.calls).toHaveLength(1);
  });

  it('a late Deny closes the deny row, keeps the card keys, and Enter opens the terminal', async () => {
    const { api, card, openTerminal } = renderLate(caseFixture('permission'));
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.keyDown(screen.getByLabelText('Note for Claude (optional)'), { key: 'Enter' });
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Note for Claude (optional)')).toBeNull();
    // Enter on the focused button is its native click.
    expect(document.activeElement).toBe(button(/^Open terminal/));
    fireEvent.click(button(/^Open terminal/));
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(openTerminal).toHaveBeenCalledTimes(2);
    expect(api.calls).toHaveLength(1);
  });

  it('Allow once pressed by keyboard leaves the focus on Open terminal', async () => {
    renderLate(caseFixture('permission'));
    button(/Allow once/).focus();
    fireEvent.click(button(/Allow once/));
    await screen.findByRole('alert');
    expect(document.activeElement).toBe(button(/^Open terminal/));
  });

  it('a late Other answer moves the focus to Open terminal and stays readable', async () => {
    renderLate(caseFixture('question'));
    const other = screen.getByLabelText(/^Other answer/);
    other.focus();
    fireEvent.change(other, { target: { value: 'teal' } });
    fireEvent.keyDown(other, { key: 'Enter' });
    await screen.findByRole('alert');
    expect(document.activeElement).toBe(button(/^Open terminal/));
    expect(screen.getByText('Not sent: teal')).toBeTruthy();
  });

  it('a key held across the refusal never activates Open terminal', async () => {
    const { api, card, openTerminal } = renderLate(caseFixture('permission'));
    fireEvent.keyDown(card, { key: 'Escape' });
    const note = screen.getByLabelText('Note for Claude (optional)');
    // Text fields keep their repeats: a held Space types spaces.
    expect(fireEvent.keyDown(note, { key: ' ', repeat: true })).toBe(true);
    fireEvent.keyDown(note, { key: 'Enter' });
    await screen.findByRole('alert');
    const open = button(/^Open terminal/);
    expect(document.activeElement).toBe(open);
    // false: the default action (the button's own click) is prevented.
    expect(fireEvent.keyDown(open, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(open, { key: ' ', repeat: true })).toBe(false);
    expect(openTerminal).not.toHaveBeenCalled();
    expect(api.calls).toHaveLength(1);
    // A fresh press keeps its native click.
    expect(fireEvent.keyDown(open, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(open, { key: ' ' })).toBe(true);
  });

  it('an asker that is back never turns the focused Open terminal into Allow once', async () => {
    const view = caseFixture('permission');
    const { api, update } = renderLate(view);
    fireEvent.click(button(/Allow once/));
    await screen.findByRole('alert');
    update({ ...view, answerInTerminal: true });
    const open = button(/^Open terminal/);
    open.focus();
    update(view);
    const allow = button(/Allow once/);
    expect(allow).not.toBe(open);
    expect(open.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.body);
    // The Enter meant for the terminal, held or fresh, lands on no action.
    fireEvent.keyDown(document.body, { key: 'Enter', repeat: true });
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(api.calls).toHaveLength(1);
  });

  it('each typed answer stays with its own question', async () => {
    const [first] = caseFixture('question').questions ?? [];
    if (first === undefined) throw new Error('no question in the fixture');
    const second = { ...first, question: 'Which size?' };
    renderLate(caseFixture('question', { questions: [first, second] }));
    const fields = screen.getAllByLabelText(/^Other answer/);
    fireEvent.change(fields[0] as HTMLElement, { target: { value: 'teal' } });
    fireEvent.change(fields[1] as HTMLElement, { target: { value: 'large' } });
    fireEvent.click(button(/^Send answer/));
    await screen.findByRole('alert');
    expect(screen.getByText('Not sent: teal').closest('li')?.textContent).toContain(first.question);
    expect(screen.getByText('Not sent: large').closest('li')?.textContent).toContain('Which size?');
  });

  it('the end of the wait never takes the focus from another field', async () => {
    const outside = document.body.appendChild(document.createElement('textarea'));
    renderLate(caseFixture('permission'));
    fireEvent.click(button(/Allow once/));
    outside.focus();
    await screen.findByRole('alert');
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('a card of a case whose wait ended shows the line and Open terminal from the start', () => {
    renderCard(caseFixture('permission', { answerInTerminal: true }));
    expect(screen.getByRole('alert').textContent).toBe(WAIT_ENDED_TEXT);
    expect(button(/^Open terminal/)).toBeTruthy();
    expect(queryButton(/Allow once/)).toBeNull();
  });

  it('an asker that is back brings the actions back and clears the line', async () => {
    const view = caseFixture('permission');
    const { update } = renderLate(view);
    fireEvent.click(button(/Allow once/));
    await screen.findByRole('alert');
    update({ ...view, answerInTerminal: true });
    expect(screen.getByRole('alert').textContent).toBe(WAIT_ENDED_TEXT);
    update(view);
    expect(button(/Allow once/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('once the case closed, its closing text stands alone', async () => {
    const view = caseFixture('permission');
    const { update } = renderLate(view);
    fireEvent.click(button(/Allow once/));
    await screen.findByRole('alert');
    update({ ...view, state: 'closed-elsewhere', closedText: 'Answered in the terminal' });
    expect(screen.getByText('Answered in the terminal')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a deny row still open when the clock passes the deadline sends nothing on Enter', () => {
    const actions = fakeActions();
    const view = caseFixture('permission');
    const { rerender } = render(<CaseCard view={view} now={FIXTURE_NOW} actions={actions} />);
    const card = screen.getByRole('article');
    fireEvent.keyDown(card, { key: 'Escape' });
    const late = FIXTURE_NOW + 10 * 60_000;
    rerender(<CaseCard view={view} now={late} actions={actions} />);
    expect(document.activeElement).toBe(button(/^Open terminal/));
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).not.toHaveBeenCalled();
    expect(actions.openTerminal).toHaveBeenCalledTimes(1);
  });
});

describe('digit keys with Shift', () => {
  it('pick option 1 when the digit comes with Shift (AZERTY)', () => {
    const view = caseFixture('question');
    const actions = fakeActions();
    const card = renderCard(view, actions);
    fireEvent.keyDown(card, { key: '1', shiftKey: true });
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(actions.decide).toHaveBeenCalledWith(view.id, {
      kind: 'answer',
      answers: { 'Do you prefer red or blue?': 'Red' },
    });
  });
});
