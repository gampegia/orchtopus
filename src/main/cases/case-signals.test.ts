// Task 5b: close signals (spec 4.2), the sweep and the click-versus-terminal race (Review Focus 2).
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseView } from '../../shared/api-types';
import type { CaseSignalKind } from '../../shared/cases';
import { hashToolInput } from '../../shared/hash';
import { HttpError } from '../api/router';
import { hookCaller } from '../api/testing';
import { HOLD_DEADLINE_S, HOLD_MS } from '../timings';
import { makeCaseHarness, nonce, SESSION, type CaseHarness } from './testing';
import type { CaseSignal } from './types';

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
});

afterEach(() => {
  h.close();
});

async function openCase(req = h.danger()): Promise<string> {
  const opened = await h.service.open(req, hookCaller(req.sessionId));
  if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
  return opened.caseId;
}

function pollOf(caseId: string, askerNonce: string, waitSeconds = 0) {
  return h.service.poll(
    caseId,
    { sessionId: SESSION, nonce: askerNonce, waitSeconds },
    new AbortController().signal,
  );
}

/** Signals about one call; the others are about the whole session. */
const CALL_SIGNALS: CaseSignalKind[] = ['request-closed', 'tool-finished'];

const CLOSE_SIGNALS: CaseSignalKind[] = [
  'request-closed',
  'terminal-answer',
  'tool-finished',
  'next-turn',
  'turn-stopped',
  'session-gone',
];

describe('close signals of ask and derived kinds (spec 4.2)', () => {
  for (const kind of ['permission', 'question', 'auto-block', 'stalled'] as const) {
    it.each(CLOSE_SIGNALS)(`a ${kind} case closes elsewhere on %s`, async (signal) => {
      let caseId: string;
      let askerNonce: string | null = null;
      // A signal about one call names it: the tool_use_id of a derived case, the input hash
      // and cwd of an ask case (C9).
      let call: Partial<CaseSignal>;
      if (kind === 'permission' || kind === 'question') {
        const req = h.permission({ kind });
        caseId = await openCase(req);
        askerNonce = req.askerNonce;
        call = { inputHash: req.inputHash, cwd: req.cwd };
      } else {
        const derived = h.derived(kind);
        caseId = derived.caseId;
        call = { toolUseId: derived.toolUseId };
      }
      const poll = askerNonce === null ? null : pollOf(caseId, askerNonce, 10);
      const ids = CALL_SIGNALS.includes(signal) ? call : {};
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: signal, ...ids });
      expect(h.service.get(caseId)?.state).toBe('closed-elsewhere');
      expect(h.events('case.closed').map((e) => e.payload)).toEqual([{ caseId, signal }]);
      if (poll) expect(await poll).toEqual({ status: 'closed' });
    });
  }

  it.each(CALL_SIGNALS)('%s without ids changes nothing (C9, X8)', async (signal) => {
    const caseId = await openCase(h.permission());
    const derived = h.derived('auto-block');
    const count = h.events().length;
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: signal });
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(h.service.get(derived.caseId)?.state).toBe('open');
    expect(h.events()).toHaveLength(count);
  });

  it('idle-without-stop is a danger signal only; it closes no ask case', async () => {
    const caseId = await openCase(h.permission());
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'idle-without-stop' });
    expect(h.service.get(caseId)?.state).toBe('open');
  });

  it('a terminal allow closes the case on tool-finished and the waiting poll answers closed (K1)', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const poll = pollOf(caseId, req.askerNonce, 10);
    // A terminal Yes does not end the waiting hook; PostToolUse comes next.
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      toolUseId: `toolu_${nonce()}`,
      inputHash: req.inputHash,
      cwd: req.cwd,
    });
    expect(await poll).toEqual({ status: 'closed' });
    expect(h.service.get(caseId)).toMatchObject({
      state: 'closed-elsewhere',
      closedText: 'Allowed in the terminal',
    });
  });

  it('a card that left blocked/waiting reads "Answered in the terminal" (F5)', async () => {
    const caseId = await openCase(h.permission());
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    expect(h.service.get(caseId)?.closedText).toBe('Answered in the terminal');
  });

  it('a PostToolUse with the same inputHash and cwd closes a toolUseId-null permission case', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      toolUseId: `toolu_${nonce()}`,
      inputHash: req.inputHash,
      cwd: req.cwd,
    });
    expect(h.service.get(caseId)?.state).toBe('closed-elsewhere');
  });

  it('a PostToolUse with another inputHash leaves it open', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    for (const over of [
      { inputHash: hashToolInput('Bash', { command: 'npm run lint' }), cwd: req.cwd },
      { inputHash: req.inputHash, cwd: 'C:\\work\\acme-web' },
    ]) {
      h.service.signal({
        origin: 'hook',
        sessionId: SESSION,
        kind: 'tool-finished',
        toolUseId: `toolu_${nonce()}`,
        ...over,
      });
    }
    expect(h.service.get(caseId)?.state).toBe('open');
  });

  it('a signal for one tool_use_id leaves the other cases of the session alone', () => {
    const autoBlock = h.derived('auto-block');
    const other = h.derived('auto-block');
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'request-closed',
      toolUseId: autoBlock.toolUseId,
    });
    expect(h.service.get(autoBlock.caseId)?.state).toBe('closed-elsewhere');
    expect(h.service.get(other.caseId)?.state).toBe('open');
  });
});

describe('close signals of a danger case (spec 4.2)', () => {
  it.each(['request-closed', 'idle-without-stop', 'next-turn', 'turn-stopped'] as const)(
    '%s parks it with reason asker-gone',
    async (signal) => {
      const req = h.danger();
      const caseId = await openCase(req);
      const poll = pollOf(caseId, req.askerNonce, 10);
      const ids = signal === 'request-closed' ? { toolUseId: req.toolUseId ?? '' } : {};
      h.service.signal({ origin: 'hook', sessionId: SESSION, kind: signal, ...ids });
      expect(h.service.get(caseId)?.state).toBe('parked');
      expect(h.events('case.parked').map((e) => e.payload)).toEqual([
        { caseId, reason: 'asker-gone' },
      ]);
      expect(await poll).toEqual({ status: 'closed' });
      // Parked already: the same signal again changes nothing.
      h.service.signal({ origin: 'hook', sessionId: SESSION, kind: signal, ...ids });
      expect(h.events('case.parked')).toHaveLength(1);
    },
  );

  it('tool-finished without a used release keeps the state and raises integrity.changed', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    const toolUseId = req.toolUseId ?? '';
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'tool-finished', toolUseId });
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(h.events('integrity.changed').map((e) => e.payload)).toEqual([
      { kind: 'ran-without-hold', caseId, sessionId: SESSION, toolUseId },
    ]);
    const notices = h.published.filter((m) => m.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      notice: {
        kind: 'integrity',
        text: 'A dangerous command ran without a hold. Check what it changed in the session.',
      },
    });
    // The same PostToolUse again raises nothing new.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'tool-finished', toolUseId });
    expect(h.events('integrity.changed')).toHaveLength(1);
    expect(h.published.filter((m) => m.kind === 'notice')).toHaveLength(1);
    // Also on a parked case.
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
    const parked = h.danger({ command: 'git reset --hard' });
    const parkedCase = await openCase(parked);
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      toolUseId: parked.toolUseId ?? '',
    });
    expect(h.service.get(parkedCase)?.state).toBe('parked');
    expect(h.events('integrity.changed')).toHaveLength(2);
  });

  it('tool-finished after a used release raises nothing', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    await pollOf(caseId, req.askerNonce);
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'tool-finished',
      toolUseId: req.toolUseId ?? '',
    });
    expect(h.events('integrity.changed')).toHaveLength(0);
    expect(h.service.get(caseId)?.state).toBe('decided');
  });

  it('session-gone from the app closes open and parked danger cases and ends their releases', async () => {
    const open = await openCase();
    const parked = await openCase(h.danger({ command: 'git reset --hard' }));
    h.store.append({
      id: randomUUID(),
      type: 'case.parked',
      at: h.now().toISOString(),
      payload: { caseId: parked, reason: 'deadline' },
    });
    const decided = await openCase(h.danger({ command: 'git clean -fdx' }));
    await h.service.decide(decided, { decision: { kind: 'allow' }, holdMs: HOLD_MS });
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
    expect(h.service.get(open)?.state).toBe('closed-elsewhere');
    expect(h.service.get(parked)?.state).toBe('closed-elsewhere');
    expect(h.service.get(decided)?.state).toBe('decided');
    expect(h.events('release.expired').map((e) => e.payload)).toMatchObject([
      { reason: 'session-gone' },
    ]);
  });

  it('any hook-origin session-gone or terminal-answer changes nothing', async () => {
    const caseId = await openCase();
    const count = h.events().length;
    for (const kind of ['session-gone', 'terminal-answer'] as const) {
      h.service.signal({ origin: 'hook', sessionId: SESSION, kind });
    }
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(h.events()).toHaveLength(count);
  });

  it('a signal of another session changes nothing', async () => {
    const caseId = await openCase();
    h.service.signal({ origin: 'app', sessionId: 'report-export', kind: 'session-gone' });
    expect(h.service.get(caseId)?.state).toBe('open');
  });
});

describe('sweep', () => {
  it('sweep parks a danger case at deadlineAt', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    h.advance(HOLD_DEADLINE_S - 1);
    h.service.sweep();
    expect(h.service.get(caseId)?.state).toBe('open');
    h.advance(1);
    h.service.sweep();
    expect(h.events('case.parked').map((e) => e.payload)).toEqual([{ caseId, reason: 'deadline' }]);
    // The asker stopped at its deadline; the sweep forgets it.
    expect(await pollOf(caseId, req.askerNonce)).toBe('unknown');
  });

  it('a joined asker with a later deadline keeps the case open until its own deadline', async () => {
    const first = h.danger({ via: 'guard' });
    const caseId = await openCase(first);
    h.advance(60);
    await h.service.open(
      {
        ...first,
        via: 'helper',
        askerNonce: nonce(),
        deadlineAt: new Date(h.now().getTime() + HOLD_DEADLINE_S * 1000).toISOString(),
      },
      hookCaller(SESSION),
    );
    h.advance(HOLD_DEADLINE_S - 60);
    h.service.sweep();
    expect(h.service.get(caseId)?.state).toBe('open');
    h.advance(60);
    h.service.sweep();
    expect(h.service.get(caseId)?.state).toBe('parked');
  });

  it('frees the memory of final cases whose askers are past their deadline', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
    await pollOf(caseId, req.askerNonce);
    expect(await pollOf(caseId, req.askerNonce)).toMatchObject({ status: 'answered' });
    h.advance(HOLD_DEADLINE_S);
    h.service.sweep();
    expect(await pollOf(caseId, req.askerNonce)).toBe('unknown');
  });

  it('a re-send by an asker already joined to a case without a verdict appends nothing', async () => {
    const req = h.danger();
    const caseId = await openCase(req);
    // The service reads its deps at call time: the danger check fails from now on.
    h.deps.classify = () => Promise.reject(new Error('detector down'));
    const again = { ...req, askerNonce: nonce() };
    const first = await h.service.open(again, hookCaller(SESSION));
    expect(first).toMatchObject({ status: 'answered', caseId });
    const joined = h.events('case.joined').length;
    await h.service.open(again, hookCaller(SESSION));
    expect(h.events('case.joined')).toHaveLength(joined);
  });
});

/** A small seeded PRNG (mulberry32): the same seed gives the same interleaving. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function ticks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

type Outcome = { view: CaseView } | { error: HttpError };

async function click(caseId: string): Promise<Outcome> {
  try {
    return { view: await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null }) };
  } catch (error) {
    if (error instanceof HttpError) return { error };
    throw error;
  }
}

/** Checks one race: one final state, at most one delivery, the loser gets 409 or a no-op. */
async function checkOneFinalState(caseId: string, askerNonce: string, outcome: Outcome) {
  const final = await pollOf(caseId, askerNonce);
  const of = (type: string) =>
    h.events(type).filter((e) => (e.payload as { caseId?: string }).caseId === caseId);
  const view = h.service.get(caseId);
  expect(of('case.decided').length + of('case.closed').length).toBe(1);
  expect(of('case.delivered').length).toBeLessThanOrEqual(1);
  if (view?.state === 'closed-elsewhere') {
    expect(outcome).toMatchObject({
      error: { status: 409, message: 'Already answered in the terminal' },
    });
    expect(final).toEqual({ status: 'closed' });
    expect(of('case.delivered')).toHaveLength(0);
    return;
  }
  expect(view?.state).toBe('decided');
  expect('view' in outcome).toBe(true);
  if (final !== 'unknown' && final.status === 'answered') {
    expect(of('case.delivered')).toHaveLength(1);
    expect(view?.deliveryState).toBe('delivered');
  } else {
    expect(final).toEqual({ status: 'closed' });
    expect(of('case.delivered')).toHaveLength(0);
    expect(view?.deliveryState).toBe('not-delivered-terminal');
  }
}

describe('a click and a terminal answer in the same tick (Review Focus 2)', () => {
  it('signal first: one final state, the click gets 409', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    await checkOneFinalState(caseId, req.askerNonce, await click(caseId));
  });

  it('click first: one final state, the decision is not delivered', async () => {
    const req = h.permission();
    const caseId = await openCase(req);
    const outcome = await click(caseId);
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    await checkOneFinalState(caseId, req.askerNonce, outcome);
    expect(h.service.get(caseId)?.deliveryState).toBe('not-delivered-terminal');
  });

  it('200 seeded interleavings of click, terminal answer and poll give one final state', async () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed);
      const req = h.permission({ command: `npm test -- run ${String(seed)}` });
      const caseId = await openCase(req);
      const delay = (): number => Math.floor(rand() * 4);
      const [outcome] = await Promise.all([
        ticks(delay()).then(() => click(caseId)),
        ticks(delay()).then(() => {
          h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
        }),
        ticks(delay()).then(() => pollOf(caseId, req.askerNonce)),
      ]);
      await checkOneFinalState(caseId, req.askerNonce, outcome);
      seen.add(h.service.get(caseId)?.state ?? 'none');
    }
    // Both winners occur, so the interleavings really differ.
    expect([...seen].sort()).toEqual(['closed-elsewhere', 'decided']);
  });
});
