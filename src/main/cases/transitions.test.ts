import { describe, expect, it } from 'vitest';
import type { CaseKind, CaseState, CloseSignal } from '../../shared/cases';
import { HttpError } from '../api/router';
import { assertTransition, type TransitionContext } from './transitions';

const KINDS: readonly CaseKind[] = [
  'permission',
  'question',
  'danger',
  'auto-block',
  'auto-paused',
  'stalled',
];
const NOT_DANGER = KINDS.filter((kind) => kind !== 'danger');
const STATES: readonly CaseState[] = ['open', 'decided', 'closed-elsewhere', 'parked'];

interface Row {
  row: string;
  from: CaseState;
  to: CaseState;
  kinds: readonly CaseKind[];
  ctx: Omit<TransitionContext, 'kind'>;
}

/**
 * The rows of the spec 1.1 table that are transitions. Not here: "none → parked" (creating a
 * case is not a transition; importParked opens it) and the `PostToolUse` without a used release
 * (same state, no transition; Task 5b).
 */
const ROWS: readonly Row[] = [
  { row: 'the user decides', from: 'open', to: 'decided', kinds: KINDS, ctx: { origin: 'app' } },
  ...(
    [
      'terminal-answer',
      'request-closed',
      'tool-finished',
      'next-turn',
      'turn-stopped',
      'session-gone',
    ] as const
  ).flatMap((signal) =>
    (['app', 'hook'] as const).map((origin): Row => ({
      row: `closed elsewhere by ${signal} (${origin})`,
      from: 'open',
      to: 'closed-elsewhere',
      kinds: NOT_DANGER,
      ctx: { origin, signal },
    })),
  ),
  {
    row: 'the asker deadline passes',
    from: 'open',
    to: 'parked',
    kinds: ['danger'],
    ctx: { origin: 'app' },
  },
  {
    row: 'a later UserPromptSubmit',
    from: 'open',
    to: 'parked',
    kinds: ['danger'],
    ctx: { origin: 'hook', signal: 'next-turn' },
  },
  {
    row: 'no rejoin after a restart',
    from: 'open',
    to: 'parked',
    kinds: ['danger'],
    ctx: { origin: 'app', signal: 'restart' },
  },
  {
    row: 'the asker re-sends inside its deadline',
    from: 'parked',
    to: 'open',
    kinds: ['danger'],
    ctx: { origin: 'hook' },
  },
  {
    row: 'session gone (open)',
    from: 'open',
    to: 'closed-elsewhere',
    kinds: ['danger'],
    ctx: { origin: 'app', signal: 'session-gone' },
  },
  {
    row: 'session gone (parked)',
    from: 'parked',
    to: 'closed-elsewhere',
    kinds: ['danger'],
    ctx: { origin: 'app', signal: 'session-gone' },
  },
  {
    row: 'the user decides a parked case',
    from: 'parked',
    to: 'decided',
    kinds: ['danger'],
    ctx: { origin: 'app' },
  },
  {
    row: 'a retry of a parked command',
    from: 'parked',
    to: 'parked',
    kinds: ['danger'],
    ctx: { origin: 'hook' },
  },
  {
    row: 'a retry after Deny',
    from: 'decided',
    to: 'decided',
    kinds: KINDS,
    ctx: { origin: 'hook' },
  },
  {
    row: 'an expired release or a new hold',
    from: 'decided',
    to: 'decided',
    kinds: ['danger'],
    ctx: { origin: 'app' },
  },
];

function refusal(run: () => void): HttpError | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof HttpError ? error : null;
  }
}

describe('assertTransition', () => {
  it.each(ROWS.flatMap((r) => r.kinds.map((kind) => [r.row, kind, r] as const)))(
    'accepts the spec 1.1 row "%s" for %s',
    (_row, kind, r) => {
      expect(() => {
        assertTransition(r.from, r.to, { kind, ...r.ctx });
      }).not.toThrow();
    },
  );

  it('accepts exactly the transition rows of the spec 1.1 table; every other pair is 409', () => {
    for (const from of STATES) {
      for (const to of STATES) {
        for (const kind of KINDS) {
          const accepted = ROWS.some(
            (r) => r.from === from && r.to === to && r.kinds.includes(kind),
          );
          if (accepted) continue;
          // The most permissive context: the app's own session-gone signal.
          const error = refusal(() => {
            assertTransition(from, to, { kind, origin: 'app', signal: 'session-gone' });
          });
          expect(error, `${kind}: ${from} → ${to}`).not.toBeNull();
          expect(error?.status).toBe(409);
        }
      }
    }
  });

  it('a hook origin never gives closed-elsewhere on a danger case', () => {
    const signals: readonly CloseSignal[] = [
      'request-closed',
      'terminal-answer',
      'idle-without-stop',
      'tool-finished',
      'next-turn',
      'turn-stopped',
      'session-gone',
      'restart',
    ];
    for (const from of ['open', 'parked'] as const) {
      for (const signal of signals) {
        const error = refusal(() => {
          assertTransition(from, 'closed-elsewhere', { kind: 'danger', origin: 'hook', signal });
        });
        expect(error?.status, `${from} ${signal}`).toBe(409);
      }
    }
  });

  it('a posted SessionEnd never closes a danger case', () => {
    // A posted SessionEnd reaches the service as a hook-origin session-gone signal.
    for (const from of ['open', 'parked'] as const) {
      const error = refusal(() => {
        assertTransition(from, 'closed-elsewhere', {
          kind: 'danger',
          origin: 'hook',
          signal: 'session-gone',
        });
      });
      expect(error?.status).toBe(409);
    }
    // The app's own signal for the same thing closes it.
    expect(() => {
      assertTransition('open', 'closed-elsewhere', {
        kind: 'danger',
        origin: 'app',
        signal: 'session-gone',
      });
    }).not.toThrow();
  });

  it('only the app decides: a hook origin cannot move an open case to decided', () => {
    const error = refusal(() => {
      assertTransition('open', 'decided', { kind: 'permission', origin: 'hook' });
    });
    expect(error?.status).toBe(409);
  });

  it('a decision on a case closed elsewhere says it was answered in the terminal', () => {
    const error = refusal(() => {
      assertTransition('closed-elsewhere', 'decided', { kind: 'permission', origin: 'app' });
    });
    expect(error?.status).toBe(409);
    expect(error?.message).toBe('Already answered in the terminal');
  });
});
