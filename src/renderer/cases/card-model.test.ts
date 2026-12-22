import { describe, expect, it } from 'vitest';
import type { CaseKind } from '../../shared/cases';
import { caseFixture, FIXTURE_NOW } from '../test-helpers/case-fixtures';
import { cardModel } from './card-model';

const MINUTE_MS = 60_000;
const iso = (offsetMs: number): string => new Date(FIXTURE_NOW + offsetMs).toISOString();

describe('cardModel labels and signals', () => {
  it.each<[CaseKind, string, string]>([
    ['permission', 'Permission', 'permission'],
    ['question', 'Question', 'permission'],
    ['danger', 'Danger', 'danger'],
    ['auto-block', 'Blocked by auto mode', 'permission'],
    ['auto-paused', 'Auto mode may be paused', 'idle'],
    ['stalled', 'Stalled', 'danger'],
  ])('%s is "%s" in the %s signal', (kind, label, signal) => {
    const model = cardModel(caseFixture(kind), FIXTURE_NOW);
    expect(model.label).toBe(label);
    expect(model.signal).toBe(signal);
  });

  it('shows the ring lamp for auto-paused only and the alert icon for danger only', () => {
    expect(cardModel(caseFixture('auto-paused'), FIXTURE_NOW).ring).toBe(true);
    expect(cardModel(caseFixture('permission'), FIXTURE_NOW).ring).toBe(false);
    expect(cardModel(caseFixture('danger'), FIXTURE_NOW).alertIcon).toBe(true);
    expect(cardModel(caseFixture('stalled'), FIXTURE_NOW).alertIcon).toBe(false);
  });
});

describe('cardModel actions and keys', () => {
  it('permission: Allow once on Enter, Deny on Esc', () => {
    const model = cardModel(caseFixture('permission'), FIXTURE_NOW);
    expect(model.primary).toEqual({ kind: 'allow', label: 'Allow once' });
    expect(model.keys).toEqual({ enter: 'allow', esc: 'deny', numbers: false });
  });

  it('danger has no primary key and no Always allow', () => {
    const model = cardModel(
      caseFixture('danger', { suggestedRule: 'Bash(git push:*)' }),
      FIXTURE_NOW,
    );
    expect(model.keys.enter).toBeNull();
    expect(model.keys.esc).toBe('deny');
    expect(model.alwaysAllow).toBeNull();
    expect(model.primary).toMatchObject({ kind: 'hold', label: 'Hold to allow once' });
  });

  it('question hides Always allow', () => {
    const model = cardModel(caseFixture('question', { suggestedRule: 'Bash(x:*)' }), FIXTURE_NOW);
    expect(model.alwaysAllow).toBeNull();
    expect(model.primary).toEqual({ kind: 'send-answer', label: 'Send answer' });
    expect(model.keys.numbers).toBe(true);
  });

  it('shows the suggested rule as the Always allow rule', () => {
    const model = cardModel(caseFixture('permission'), FIXTURE_NOW);
    expect(model.alwaysAllow).toEqual({ rule: 'Bash(npm install:*)' });
  });

  it('Always allow hidden and the reason shown when alwaysAllowRefusal is set', () => {
    const model = cardModel(
      caseFixture('permission', { alwaysAllowRefusal: 'The command contains a secret.' }),
      FIXTURE_NOW,
    );
    expect(model.alwaysAllow).toBeNull();
    expect(model.alwaysAllowReason).toBe('The command contains a secret.');
  });

  it('auto-block: Allow once on Enter, Dismiss on Esc, no Always allow', () => {
    const model = cardModel(caseFixture('auto-block'), FIXTURE_NOW);
    expect(model.primary).toEqual({ kind: 'allow', label: 'Allow once' });
    expect(model.deny).toEqual({ kind: 'dismiss', label: 'Dismiss' });
    expect(model.keys).toEqual({ enter: 'allow', esc: 'dismiss', numbers: false });
    expect(model.alwaysAllow).toBeNull();
  });

  it('card model: auto-block without command offers only Dismiss', () => {
    const model = cardModel(caseFixture('auto-block', { command: null }), FIXTURE_NOW);
    expect(model.primary).toBeNull();
    expect(model.deny).toEqual({ kind: 'dismiss', label: 'Dismiss' });
    expect(model.keys).toEqual({ enter: null, esc: 'dismiss', numbers: false });
    expect(model.alwaysAllow).toBeNull();
  });

  it('card model: an auto-block with blank command text offers only Dismiss', () => {
    const model = cardModel(caseFixture('auto-block', { command: ' \t ' }), FIXTURE_NOW);
    expect(model.primary).toBeNull();
    expect(model.keys.enter).toBeNull();
  });

  it('card model: an auto-block of only a hidden space (U+00A0) offers Allow once, raw or as its marker', () => {
    // The server sends the marker and decides on the raw text: both must count as text.
    for (const command of ['\u00a0', '⟨U+00A0⟩']) {
      const model = cardModel(caseFixture('auto-block', { command }), FIXTURE_NOW);
      expect(model.primary).toEqual({ kind: 'allow', label: 'Allow once' });
    }
  });

  it('card model: an allowed auto-block without command that a restart left undelivered offers no Send again', () => {
    const model = cardModel(
      caseFixture('auto-block', {
        command: null,
        state: 'decided',
        deliveryState: 'not-delivered-restart',
      }),
      FIXTURE_NOW,
    );
    expect(model.primary).toBeNull();
    expect(model.keys).toEqual({ enter: null, esc: null, numbers: false });
    expect(model.resultText).toBe('Not delivered');
  });

  it('auto-paused: Got it on Enter, nothing on Esc', () => {
    const model = cardModel(caseFixture('auto-paused'), FIXTURE_NOW);
    expect(model.primary).toEqual({ kind: 'got-it', label: 'Got it' });
    expect(model.keys).toEqual({ enter: 'got-it', esc: null, numbers: false });
  });

  it('stalled: Open terminal on Enter and a Stop session action', () => {
    const model = cardModel(caseFixture('stalled'), FIXTURE_NOW);
    expect(model.primary).toEqual({ kind: 'open-terminal', label: 'Open terminal' });
    expect(model.stopSession).toBe(true);
    expect(model.keys.enter).toBe('open-terminal');
  });

  it('a text question and a terminal-only case offer Open terminal only', () => {
    const text = cardModel(
      caseFixture('question', { questions: null, lastAssistantMessage: 'Which one?' }),
      FIXTURE_NOW,
    );
    const terminal = cardModel(caseFixture('permission', { terminalOnly: true }), FIXTURE_NOW);
    for (const model of [text, terminal]) {
      expect(model.primary).toEqual({ kind: 'open-terminal', label: 'Open terminal' });
      expect(model.deny).toBeNull();
      expect(model.alwaysAllow).toBeNull();
      expect(model.keys.esc).toBeNull();
    }
  });
});

describe('cardModel wait text', () => {
  it('counts the minutes up: 9 min ahead gives 9, 8.5 min gives 9', () => {
    const nine = cardModel(
      caseFixture('permission', { waitUntil: iso(9 * MINUTE_MS) }),
      FIXTURE_NOW,
    );
    const half = cardModel(
      caseFixture('permission', { waitUntil: iso(8.5 * MINUTE_MS) }),
      FIXTURE_NOW,
    );
    expect(nine.waitText).toBe('Answer here within 9 min, then in the terminal');
    expect(half.waitText).toBe('Answer here within 9 min, then in the terminal');
  });

  it('says "Answer in the terminal" once the wait is past or the answer moved', () => {
    const past = cardModel(caseFixture('permission', { waitUntil: iso(-1) }), FIXTURE_NOW);
    expect(past.waitText).toBe('Answer in the terminal');
    expect(past.primary).toEqual({ kind: 'open-terminal', label: 'Open terminal' });
    const moved = cardModel(caseFixture('permission', { answerInTerminal: true }), FIXTURE_NOW);
    expect(moved.waitText).toBe('Answer in the terminal');
    expect(moved.deny).toBeNull();
  });

  it('a wait the server called ended leaves Open terminal only, on permission and question', () => {
    for (const kind of ['permission', 'question'] as const) {
      const model = cardModel(caseFixture(kind), FIXTURE_NOW, true);
      expect(model.primary).toEqual({ kind: 'open-terminal', label: 'Open terminal' });
      expect(model.deny).toBeNull();
      expect(model.alwaysAllow).toBeNull();
      expect(model.keys).toEqual({ enter: 'open-terminal', esc: null, numbers: false });
      expect(model.waitText).toBe('Answer in the terminal');
    }
  });

  it('danger: paused until you decide, parked, expired', () => {
    expect(cardModel(caseFixture('danger'), FIXTURE_NOW).waitText).toBe('Paused until you decide');
    expect(cardModel(caseFixture('danger', { state: 'parked' }), FIXTURE_NOW).waitText).toBe(
      'Parked. Claude was told to wait.',
    );
    const expired = cardModel(
      caseFixture('danger', {
        state: 'decided',
        deliveryState: 'delivered',
        release: { state: 'expired', expiresAt: iso(-1) },
      }),
      FIXTURE_NOW,
    );
    expect(expired.waitText).toBe('Not used within 5 min. Hold again.');
    expect(expired.primary).toMatchObject({ kind: 'hold', label: 'Hold again' });
  });

  it('expired release with not-delivered-restart shows only Send again and "Not delivered"', () => {
    const model = cardModel(
      caseFixture('danger', {
        state: 'decided',
        deliveryState: 'not-delivered-restart',
        release: { state: 'expired', expiresAt: iso(-1) },
      }),
      FIXTURE_NOW,
    );
    expect(model.primary).toEqual({ kind: 'send-again', label: 'Send again', hold: true });
    expect(model.resultText).toBe('Not delivered');
    expect(model.waitText).toBeNull();
    expect(JSON.stringify(model)).not.toContain('Hold again');
  });

  it('send again is a plain button on a case that is not dangerous', () => {
    const model = cardModel(
      caseFixture('auto-block', { state: 'decided', deliveryState: 'not-delivered-restart' }),
      FIXTURE_NOW,
    );
    expect(model.primary).toEqual({ kind: 'send-again', label: 'Send again', hold: false });
    expect(model.keys.enter).toBe('send-again');
  });

  it('not-delivered-terminal has a text and no action', () => {
    const model = cardModel(
      caseFixture('permission', { state: 'decided', deliveryState: 'not-delivered-terminal' }),
      FIXTURE_NOW,
    );
    expect(model.resultText).toBe('Not delivered: the terminal answered first');
    expect(model.primary).toBeNull();
  });

  it('waiting delivery says "Waiting to deliver"', () => {
    const model = cardModel(
      caseFixture('danger', {
        state: 'decided',
        deliveryState: 'waiting',
        release: { state: 'created', expiresAt: null },
      }),
      FIXTURE_NOW,
    );
    expect(model.waitText).toBe('Waiting to deliver');
    expect(model.primary).toBeNull();
  });

  it('auto-block says the session went on', () => {
    expect(cardModel(caseFixture('auto-block'), FIXTURE_NOW).waitText).toBe(
      'The session went on without it.',
    );
  });

  it('stalled shows the idle minutes', () => {
    const model = cardModel(
      caseFixture('stalled', {
        stall: { idleMinutes: 12, lastEvent: 'PostToolUse', openTool: null },
      }),
      FIXTURE_NOW,
    );
    expect(model.waitText).toBe('Busy, no activity for 12 min');
  });
});

describe('cardModel results', () => {
  it('a used release shows the done hold button with the session name', () => {
    const model = cardModel(
      caseFixture('danger', {
        state: 'decided',
        deliveryState: 'delivered',
        release: { state: 'used', expiresAt: iso(MINUTE_MS) },
      }),
      FIXTURE_NOW,
    );
    expect(model.primary).toMatchObject({
      kind: 'hold',
      doneText: 'Allowed once · sent to upload-fix',
    });
  });

  it('a case that closed elsewhere shows its closed text and no action', () => {
    const model = cardModel(
      caseFixture('permission', {
        state: 'closed-elsewhere',
        closedText: 'Allowed in the terminal',
        closedAt: iso(0),
      }),
      FIXTURE_NOW,
    );
    expect(model.resultText).toBe('Allowed in the terminal');
    expect(model.primary).toBeNull();
    expect(model.keys).toEqual({ enter: null, esc: null, numbers: false });
  });
});

describe('cardModel chips', () => {
  it('"Asked N times" only from 2 identical asks', () => {
    expect(cardModel(caseFixture('permission', { identicalCount: 1 }), FIXTURE_NOW).chips).toEqual(
      [],
    );
    const chips = cardModel(caseFixture('permission', { identicalCount: 2 }), FIXTURE_NOW).chips;
    expect(chips).toEqual([{ id: 'asked', text: 'Asked 2 times' }]);
  });

  it('shows Outside worktree and the hidden character count', () => {
    const chips = cardModel(
      caseFixture('permission', { outsideWorktree: true, hiddenCharCount: 2 }),
      FIXTURE_NOW,
    ).chips;
    expect(chips.map((chip) => chip.text)).toEqual([
      'Outside worktree',
      'Contains 2 hidden characters',
    ]);
    const one = cardModel(caseFixture('permission', { hiddenCharCount: 1 }), FIXTURE_NOW).chips;
    expect(one.map((chip) => chip.text)).toEqual(['Contains 1 hidden character']);
  });

  it('shows the shell flags as words', () => {
    const chips = cardModel(
      caseFixture('danger', { shellFlags: { sandboxOff: true, background: true } }),
      FIXTURE_NOW,
    ).chips;
    expect(chips.map((chip) => chip.text)).toEqual(['Sandbox off', 'Runs in background']);
  });

  it('shows no flag chip for a non-shell tool or unset flags', () => {
    expect(cardModel(caseFixture('permission', { shellFlags: null }), FIXTURE_NOW).chips).toEqual(
      [],
    );
    expect(
      cardModel(
        caseFixture('permission', { shellFlags: { sandboxOff: false, background: false } }),
        FIXTURE_NOW,
      ).chips,
    ).toEqual([]);
  });
});

describe('cardModel blast radius', () => {
  it('pending, ready and unavailable never show 0', () => {
    const pending = cardModel(
      caseFixture('danger', {
        blastRadius: { status: 'pending', summary: null, atLeast: false, reason: null },
      }),
      FIXTURE_NOW,
    );
    expect(pending.blast).toBe('Checking what it touches');
    const ready = cardModel(
      caseFixture('danger', {
        blastRadius: { status: 'ready', summary: '12 files', atLeast: true, reason: null },
      }),
      FIXTURE_NOW,
    );
    expect(ready.blast).toBe('12 files (at least)');
    const unavailable = cardModel(
      caseFixture('danger', {
        blastRadius: {
          status: 'unavailable',
          summary: null,
          atLeast: false,
          reason: 'The folder is outside the project.',
        },
      }),
      FIXTURE_NOW,
    );
    expect(unavailable.blast).toBe('Not available: The folder is outside the project.');
  });
});
