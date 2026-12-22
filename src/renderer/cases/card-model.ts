// What a case card shows, as plain data (spec 4.1, DESIGN.md section 6). Pure: the component
// renders it and a test reads it. One function per card state keeps each kind's rules in one place.
import type { CaseView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { hasCommandText } from '../../shared/command-text';
import type { StateSignal } from '../../shared/state-words';
import { RELEASE_TTL_S } from '../../main/timings';

const MINUTE_MS = 60_000;

export interface CardChip {
  id: 'asked' | 'outside' | 'hidden' | 'sandbox' | 'background';
  text: string;
}

export type PrimaryAction =
  | { kind: 'allow'; label: 'Allow once' }
  | { kind: 'send-answer'; label: 'Send answer' }
  | { kind: 'open-terminal'; label: 'Open terminal' }
  | { kind: 'got-it'; label: 'Got it' }
  /** The hold button. `doneText` is set once the hold was used: the button then shows it. */
  | { kind: 'hold'; label: 'Hold to allow once' | 'Hold again'; doneText: string | null }
  /** A decision whose delivery a restart dropped; a hold button when `hold` is set. */
  | { kind: 'send-again'; label: 'Send again'; hold: boolean };

/** What Enter does on the card; null when nothing may happen by key. */
export type EnterKey = 'allow' | 'send-answer' | 'open-terminal' | 'got-it' | 'send-again' | null;

export interface CardModel {
  label: string;
  signal: StateSignal;
  /** A ring lamp (auto-paused) instead of a filled one. */
  ring: boolean;
  alertIcon: boolean;
  primary: PrimaryAction | null;
  /** Esc: the Deny row for most kinds, a plain Dismiss for an auto-block; null for none. */
  deny: { kind: 'deny' | 'dismiss'; label: 'Deny' | 'Dismiss' } | null;
  alwaysAllow: { rule: string } | null;
  /** Why Always allow is missing, shown in its place. */
  alwaysAllowReason: string | null;
  stopSession: boolean;
  /** The key table: Enter, Esc and the number keys of a question. */
  keys: { enter: EnterKey; esc: 'deny' | 'dismiss' | null; numbers: boolean };
  /** What the card waits for, or how a pending delivery stands. */
  waitText: string | null;
  /** How the case ended, or why a delivery failed. */
  resultText: string | null;
  chips: CardChip[];
  /** The blast radius line of a danger card; never a bare 0. */
  blast: string | null;
  /** Plain facts under the command: category, limits, the stall's last event. */
  details: string[];
}

const KIND_LABEL: Record<CaseKind, string> = {
  permission: 'Permission',
  question: 'Question',
  danger: 'Danger',
  'auto-block': 'Blocked by auto mode',
  'auto-paused': 'Auto mode may be paused',
  stalled: 'Stalled',
};

const KIND_SIGNAL: Record<CaseKind, StateSignal> = {
  permission: 'permission',
  question: 'permission',
  danger: 'danger',
  'auto-block': 'permission',
  'auto-paused': 'idle',
  stalled: 'danger',
};

/** The word, signal and lamp style of a kind: the card head, the Then strip and the inbox rows. */
export interface KindLook {
  label: string;
  signal: StateSignal;
  /** A ring lamp (auto-paused) instead of a filled one. */
  ring: boolean;
  alertIcon: boolean;
}

export function kindLook(kind: CaseKind): KindLook {
  return {
    label: KIND_LABEL[kind],
    signal: KIND_SIGNAL[kind],
    ring: kind === 'auto-paused',
    alertIcon: kind === 'danger',
  };
}

function chipsOf(view: CaseView): CardChip[] {
  const chips: CardChip[] = [];
  if (view.identicalCount >= 2) {
    chips.push({ id: 'asked', text: `Asked ${String(view.identicalCount)} times` });
  }
  if (view.outsideWorktree) chips.push({ id: 'outside', text: 'Outside worktree' });
  if (view.hiddenCharCount > 0) {
    const noun = view.hiddenCharCount === 1 ? 'character' : 'characters';
    chips.push({
      id: 'hidden',
      text: `Contains ${String(view.hiddenCharCount)} hidden ${noun}`,
    });
  }
  if (view.shellFlags?.sandboxOff === true) chips.push({ id: 'sandbox', text: 'Sandbox off' });
  if (view.shellFlags?.background === true) {
    chips.push({ id: 'background', text: 'Runs in background' });
  }
  return chips;
}

function blastOf(view: CaseView): string | null {
  const blast = view.blastRadius;
  if (blast === null) return null;
  if (blast.status === 'pending') return 'Checking what it touches';
  if (blast.status === 'unavailable') {
    return `Not available${blast.reason === null ? '' : `: ${blast.reason}`}`;
  }
  const summary = blast.summary ?? 'Nothing found';
  return blast.atLeast ? `${summary} (at least)` : summary;
}

function detailsOf(view: CaseView): string[] {
  const details: string[] = [];
  if (view.kind === 'auto-block' && view.category !== null) {
    details.push(`Category: ${view.category}`);
  }
  if (view.kind === 'auto-paused') {
    if (view.pauseLimits !== null) {
      details.push(
        `${String(view.pauseLimits.inARow)} blocked in a row, ${String(view.pauseLimits.total)} in total`,
      );
    }
    details.push('Allowing one turns auto mode back on');
  }
  if (view.kind === 'stalled' && view.stall !== null) {
    details.push(`Last event: ${view.stall.lastEvent}`);
    if (view.stall.openTool !== null) details.push(`Open tool call: ${view.stall.openTool}`);
  }
  return details;
}

const NO_KEYS: CardModel['keys'] = { enter: null, esc: null, numbers: false };

/** The part of the model that depends on the card's state; the rest is the same for every state. */
type StateModel = Pick<
  CardModel,
  | 'primary'
  | 'deny'
  | 'alwaysAllow'
  | 'alwaysAllowReason'
  | 'stopSession'
  | 'keys'
  | 'waitText'
  | 'resultText'
>;

const TERMINAL_ONLY: StateModel = {
  primary: { kind: 'open-terminal', label: 'Open terminal' },
  deny: null,
  alwaysAllow: null,
  alwaysAllowReason: null,
  stopSession: false,
  keys: { enter: 'open-terminal', esc: null, numbers: false },
  waitText: 'Answer in the terminal',
  resultText: null,
};

function holdWaitText(view: CaseView): string {
  return view.state === 'parked' ? 'Parked. Claude was told to wait.' : 'Paused until you decide';
}

/** A card that still waits for the user (`open`, or `parked` for a danger case). */
function openState(view: CaseView, now: number, waitEnded: boolean): StateModel {
  switch (view.kind) {
    case 'danger':
      return {
        primary: { kind: 'hold', label: 'Hold to allow once', doneText: null },
        deny: { kind: 'deny', label: 'Deny' },
        alwaysAllow: null,
        alwaysAllowReason: null,
        stopSession: false,
        keys: { enter: null, esc: 'deny', numbers: false },
        waitText: holdWaitText(view),
        resultText: null,
      };
    case 'permission':
    case 'question': {
      const waitUntil = view.waitUntil === null ? Number.NaN : Date.parse(view.waitUntil);
      // No deadline, one that has passed, or a wait the server called ended (A7): Claude Code's
      // own prompt is the only place left.
      const expired = waitEnded || Number.isNaN(waitUntil) || waitUntil <= now;
      const textQuestion = view.kind === 'question' && view.questions === null;
      if (view.terminalOnly || view.answerInTerminal || expired || textQuestion) {
        return TERMINAL_ONLY;
      }
      const minutes = Math.max(1, Math.ceil((waitUntil - now) / MINUTE_MS));
      const waitText = `Answer here within ${String(minutes)} min, then in the terminal`;
      const isQuestion = view.kind === 'question';
      return {
        primary: isQuestion
          ? { kind: 'send-answer', label: 'Send answer' }
          : { kind: 'allow', label: 'Allow once' },
        deny: { kind: 'deny', label: 'Deny' },
        alwaysAllow:
          !isQuestion && view.alwaysAllowRefusal === null && view.suggestedRule !== null
            ? { rule: view.suggestedRule }
            : null,
        alwaysAllowReason: isQuestion ? null : view.alwaysAllowRefusal,
        stopSession: false,
        keys: {
          enter: isQuestion ? 'send-answer' : 'allow',
          esc: 'deny',
          numbers: isQuestion,
        },
        waitText,
        resultText: null,
      };
    }
    case 'auto-block': {
      // A1: a block whose command was not kept cannot be allowed (the server refuses it too).
      const allowable = hasCommandText(view.command);
      return {
        primary: allowable ? { kind: 'allow', label: 'Allow once' } : null,
        deny: { kind: 'dismiss', label: 'Dismiss' },
        alwaysAllow: null,
        alwaysAllowReason: null,
        stopSession: false,
        keys: { enter: allowable ? 'allow' : null, esc: 'dismiss', numbers: false },
        waitText: 'The session went on without it.',
        resultText: null,
      };
    }
    case 'auto-paused':
      return {
        primary: { kind: 'got-it', label: 'Got it' },
        deny: null,
        alwaysAllow: null,
        alwaysAllowReason: null,
        stopSession: false,
        keys: { enter: 'got-it', esc: null, numbers: false },
        waitText: null,
        resultText: null,
      };
    case 'stalled':
      return {
        primary: { kind: 'open-terminal', label: 'Open terminal' },
        deny: null,
        alwaysAllow: null,
        alwaysAllowReason: null,
        stopSession: true,
        keys: { enter: 'open-terminal', esc: null, numbers: false },
        waitText:
          view.stall === null
            ? 'Busy, no recent activity'
            : `Busy, no activity for ${String(view.stall.idleMinutes)} min`,
        resultText: null,
      };
  }
}

const FINAL: Pick<StateModel, 'deny' | 'alwaysAllow' | 'alwaysAllowReason' | 'stopSession'> = {
  deny: null,
  alwaysAllow: null,
  alwaysAllowReason: null,
  stopSession: false,
};

/** A case with a decision or one that closed elsewhere: what is left is delivery. */
function finalState(view: CaseView): StateModel {
  const closed = view.closedText;
  if (view.state === 'closed-elsewhere') {
    return {
      ...FINAL,
      primary: null,
      keys: NO_KEYS,
      waitText: null,
      resultText: closed ?? 'Closed elsewhere',
    };
  }
  const danger = view.kind === 'danger';
  switch (view.deliveryState) {
    case 'not-delivered-terminal':
      return {
        ...FINAL,
        primary: null,
        keys: NO_KEYS,
        waitText: null,
        resultText: 'Not delivered: the terminal answered first',
      };
    case 'not-delivered-restart':
      // A1: an auto-block allow without its command has no turn to send again.
      if (view.kind === 'auto-block' && !hasCommandText(view.command)) {
        return {
          ...FINAL,
          primary: null,
          keys: NO_KEYS,
          waitText: null,
          resultText: 'Not delivered',
        };
      }
      return {
        ...FINAL,
        primary: { kind: 'send-again', label: 'Send again', hold: danger },
        keys: { enter: danger ? null : 'send-again', esc: null, numbers: false },
        waitText: null,
        resultText: 'Not delivered',
      };
    case 'waiting':
      return {
        ...FINAL,
        primary: null,
        keys: NO_KEYS,
        waitText: 'Waiting to deliver',
        resultText: null,
      };
    case 'none':
    case 'delivered':
      break;
  }
  if (danger && view.release?.state === 'expired') {
    return {
      ...FINAL,
      primary: { kind: 'hold', label: 'Hold again', doneText: null },
      keys: NO_KEYS,
      waitText: `Not used within ${String(RELEASE_TTL_S / 60)} min. Hold again.`,
      resultText: null,
    };
  }
  if (danger && view.release !== null) {
    return {
      ...FINAL,
      primary: {
        kind: 'hold',
        label: 'Hold to allow once',
        doneText: `Allowed once · sent to ${view.sessionTask}`,
      },
      keys: NO_KEYS,
      waitText: null,
      resultText: null,
    };
  }
  return {
    ...FINAL,
    primary: null,
    keys: NO_KEYS,
    waitText: null,
    resultText: closed ?? 'Answered',
  };
}

/** `waitEnded`: the server refused a decision because the asker stopped waiting (A7). */
export function cardModel(view: CaseView, now: number, waitEnded = false): CardModel {
  const isFinal = view.state === 'decided' || view.state === 'closed-elsewhere';
  return {
    ...kindLook(view.kind),
    ...(isFinal ? finalState(view) : openState(view, now, waitEnded)),
    chips: chipsOf(view),
    blast: blastOf(view),
    details: detailsOf(view),
  };
}
