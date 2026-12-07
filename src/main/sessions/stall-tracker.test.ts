import { describe, expect, it, vi } from 'vitest';
import type { CaseKind } from '../../shared/cases';
import type { EnvelopeValue, HookEnvelope } from '../../shared/hook-envelope';
import type { CaseService, DerivedCaseRequest } from '../cases/types';
import { createStallTracker } from './stall-tracker';

const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const SESSION = '11111111-1111-1111-1111-111111111111';
const SESSION_2 = '22222222-2222-2222-2222-222222222222';
const MIN = 60_000;
const SEC = 1_000;

function makeEnvelope(
  hook: string,
  fields: Record<string, EnvelopeValue> = {},
  atMs = T0,
  sessionId = SESSION,
): HookEnvelope {
  return {
    v: 1,
    id: `env-${hook}-${String(atMs)}`,
    at: new Date(atMs).toISOString(),
    mode: 'hook',
    hook,
    sessionId,
    cwd: 'C:\\work\\acme-app',
    fields,
  };
}

interface HarnessOptions {
  openDerived?: (req: DerivedCaseRequest) => Promise<null>;
  closeDerived?: (sessionId: string, kind: CaseKind, reason: string) => void;
}

function makeHarness(startAt = T0, options: HarnessOptions = {}) {
  let time = startAt;
  const logs: string[] = [];
  const opened: DerivedCaseRequest[] = [];
  const seenKeys = new Set<string>();
  const closed: Array<{ sessionId: string; kind: string; reason: string }> = [];
  const cases: Pick<CaseService, 'openDerived' | 'closeDerived'> = {
    openDerived: vi.fn((req: DerivedCaseRequest) => {
      if (options.openDerived) return options.openDerived(req);
      const key = `${req.sessionId}\0${req.kind}\0${req.derivedId}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        opened.push(req);
      }
      return Promise.resolve(null);
    }),
    closeDerived: vi.fn((sessionId: string, kind: CaseKind, reason: string) => {
      options.closeDerived?.(sessionId, kind, reason);
      closed.push({ sessionId, kind, reason });
    }),
  };
  const tracker = createStallTracker({
    cases,
    now: () => time,
    log: (message) => logs.push(message),
  });
  return {
    tracker,
    logs,
    setTime: (ms: number) => {
      time = ms;
    },
    cases,
    opened,
    closed,
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('createStallTracker', () => {
  it('a busy session with no event for 10 min opens one stalled case', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toMatchObject({
      sessionId: SESSION,
      kind: 'stalled',
      toolName: null,
      input: { idleMinutes: 10, lastEvent: 'none', openTool: null },
      facts: {
        title: 'Session stalled',
        description: 'No hook event for 10 min.',
      },
      counted: true,
    });
    expect(h.opened[0]?.derivedId).toMatch(/^stall:/);

    // Idempotent on repeated tick().
    h.advance(5 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
  });

  it('no case at 9 min 59 s', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(9 * MIN + 59 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);
  });

  it('status idle never stalls (reads status, never state)', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: 'permission' });
    h.advance(20 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    // Conversely, state: 'blocked' with status: 'busy' DOES stall when silent for 10 min.
    const h2 = makeHarness();
    h2.tracker.onObserved(SESSION, { state: 'blocked', status: 'busy', waitingFor: null });
    h2.advance(10 * MIN);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(1);

    // 'unknown' keeps previous busy state (idle stays idle, busy stays busy).
    h.tracker.onObserved(SESSION, 'unknown');
    h.advance(20 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);
  });

  it('MessageDisplay every 2.7 s keeps a busy session from stalling', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    const end = T0 + 15 * MIN;
    while (h.now() < end) {
      h.advance(2700);
      h.tracker.onEnvelope(SESSION, makeEnvelope('MessageDisplay', {}, h.now()));
      h.tracker.tick();
    }
    expect(h.opened).toHaveLength(0);
  });

  it('any hook event, Notification and Stop included, restarts the count', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });

    h.advance(9 * MIN);
    h.tracker.onEnvelope(SESSION, makeEnvelope('Notification', {}, h.now()));
    h.advance(9 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', {}, h.now()));
    h.advance(9 * MIN + 59 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.advance(1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
  });

  describe('an open Bash call counts from the end of its limit', () => {
    it('with tool_timeout_ms 300_000: stalled at t0 + 300s + 600s, not before', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onEnvelope(
        SESSION,
        makeEnvelope(
          'PreToolUse',
          { tool_name: 'Bash', tool_use_id: 'tu-1', tool_timeout_ms: 300_000 },
          h.now(),
        ),
      );

      h.advance(300 * SEC + 599 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
      expect(h.opened[0]).toMatchObject({
        toolName: 'Bash',
        input: { idleMinutes: 15, lastEvent: 'PreToolUse', openTool: 'Bash' },
        facts: {
          title: 'Session stalled',
          description: 'No hook event for 15 min while Bash is running.',
        },
      });
    });

    it('without a timeout the limit is 120 s (Bash and PowerShell)', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onEnvelope(
        SESSION,
        makeEnvelope('PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-2' }, h.now()),
      );

      h.advance(120 * SEC + 599 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);

      const hPs = makeHarness();
      hPs.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      hPs.tracker.onEnvelope(
        SESSION,
        makeEnvelope('PreToolUse', { tool_name: 'PowerShell', tool_use_id: 'tu-ps' }, hPs.now()),
      );
      hPs.advance(120 * SEC + 599 * SEC);
      hPs.tracker.tick();
      expect(hPs.opened).toHaveLength(0);
      hPs.advance(1 * SEC);
      hPs.tracker.tick();
      expect(hPs.opened).toHaveLength(1);
    });

    it('PostToolUse (and PostToolUseFailure) of the same tool_use_id ends the window', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onEnvelope(
        SESSION,
        makeEnvelope(
          'PreToolUse',
          { tool_name: 'Bash', tool_use_id: 'tu-3', tool_timeout_ms: 300_000 },
          h.now(),
        ),
      );

      h.advance(10 * SEC);
      h.tracker.onEnvelope(
        SESSION,
        makeEnvelope('PostToolUse', { tool_name: 'Bash', tool_use_id: 'tu-3' }, h.now()),
      );
      expect(h.tracker.facts(SESSION).openTool).toBeNull();

      h.advance(10 * MIN - 1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);

      // PostToolUseFailure also removes open call.
      const hFail = makeHarness();
      hFail.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      hFail.tracker.onEnvelope(
        SESSION,
        makeEnvelope(
          'PreToolUse',
          { tool_name: 'Bash', tool_use_id: 'tu-4', tool_timeout_ms: 300_000 },
          hFail.now(),
        ),
      );
      hFail.advance(5 * SEC);
      hFail.tracker.onEnvelope(
        SESSION,
        makeEnvelope('PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'tu-4' }, hFail.now()),
      );
      expect(hFail.tracker.facts(SESSION).openTool).toBeNull();
      hFail.advance(10 * MIN);
      hFail.tracker.tick();
      expect(hFail.opened).toHaveLength(1);
    });

    it('another tool counts from its PreToolUse', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onEnvelope(
        SESSION,
        makeEnvelope('PreToolUse', { tool_name: 'Read', tool_use_id: 'tu-read' }, h.now()),
      );

      h.advance(10 * MIN - 1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
      expect(h.opened[0]).toMatchObject({
        toolName: 'Read',
        input: { idleMinutes: 10, lastEvent: 'PreToolUse', openTool: 'Read' },
        facts: {
          title: 'Session stalled',
          description: 'No hook event for 10 min while Read is running.',
        },
      });
    });
  });

  it('a running background task after Stop (background_running 1) never stalls until a later event shows 0 or a UserPromptSubmit arrives', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', { background_running: 1 }, h.now()));

    // MessageDisplay does not carry background_running, so bgRunning stays true.
    h.advance(5 * MIN);
    h.tracker.onEnvelope(SESSION, makeEnvelope('MessageDisplay', {}, h.now()));
    h.advance(20 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    // Later event showing background_running: 0 clears it and starts the 10-min count.
    h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', { background_running: 0 }, h.now()));
    h.advance(9 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);
    h.advance(1 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);

    // UserPromptSubmit also clears bgRunning.
    const h2 = makeHarness();
    h2.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h2.tracker.onEnvelope(SESSION, makeEnvelope('Stop', { background_running: 1 }, h2.now()));
    h2.advance(15 * MIN);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(0);

    h2.tracker.onEnvelope(SESSION, makeEnvelope('UserPromptSubmit', {}, h2.now()));
    h2.advance(10 * MIN);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(1);
  });

  it('closes the open stalled case on any hook event, on status leaving busy, on stop and on forget', () => {
    // Hook event closes.
    const h1 = makeHarness();
    h1.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h1.advance(10 * MIN);
    h1.tracker.tick();
    expect(h1.opened).toHaveLength(1);
    h1.tracker.onEnvelope(SESSION, makeEnvelope('MessageDisplay', {}, h1.now()));
    expect(h1.closed).toHaveLength(1);
    expect(h1.closed[0]?.kind).toBe('stalled');

    // Status leaving busy closes (including 'missing').
    const h2 = makeHarness();
    h2.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h2.advance(10 * MIN);
    h2.tracker.tick();
    h2.tracker.onObserved(SESSION, { state: 'done', status: 'idle', waitingFor: null });
    expect(h2.closed).toHaveLength(1);

    const h2b = makeHarness();
    h2b.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h2b.advance(10 * MIN);
    h2b.tracker.tick();
    h2b.tracker.onObserved(SESSION, 'missing');
    expect(h2b.closed).toHaveLength(1);

    // Stop closes.
    const h3 = makeHarness();
    h3.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h3.advance(10 * MIN);
    h3.tracker.tick();
    h3.tracker.onEnvelope(SESSION, makeEnvelope('Stop', {}, h3.now()));
    expect(h3.closed).toHaveLength(1);

    // Forget closes and drops state.
    const h4 = makeHarness();
    h4.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h4.advance(10 * MIN);
    h4.tracker.tick();
    h4.tracker.forget(SESSION);
    expect(h4.closed).toHaveLength(1);
    h4.advance(10 * MIN);
    h4.tracker.tick();
    expect(h4.opened).toHaveLength(1);
  });

  it('no stalled case opens while a permission, question or danger case of the session is open, and an open one closes when such a case opens', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onBlockingCases(SESSION, 1);
    h.advance(15 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    // When blocking cases drop to 0, stalling can open.
    h.tracker.onBlockingCases(SESSION, 0);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);

    // Opening a blocking case closes the open stalled case immediately.
    h.tracker.onBlockingCases(SESSION, 1);
    expect(h.closed).toHaveLength(1);
    expect(h.closed[0]?.sessionId).toBe(SESSION);
    expect(h.closed[0]?.kind).toBe('stalled');
  });

  it('power resume restarts every clock', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onObserved(SESSION_2, { state: 'working', status: 'busy', waitingFor: null });

    h.advance(9 * MIN);
    h.tracker.onPowerResume();

    h.advance(9 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.advance(1 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(2);
  });

  it('app start counts from the start time, not from old log events', () => {
    const h = makeHarness(T0);
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    // Even if an envelope carries an old `at` timestamp from a log, the clock uses app/now time.
    h.advance(9 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.advance(1 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.derivedId).toBe(`stall:${new Date(T0).toISOString()}`);

    // Passing an envelope with an old `at` timestamp counts from `now`, not `envelope.at`.
    const h2 = makeHarness(T0);
    h2.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h2.tracker.onEnvelope(SESSION, makeEnvelope('Notification', {}, T0 - 20 * MIN));
    h2.advance(9 * MIN);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(0);
    h2.advance(1 * MIN);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(1);
  });

  it('facts(sessionId) returns accurate idleMinutes, lastEvent, openTool', () => {
    const h = makeHarness(T0);
    expect(h.tracker.facts(SESSION)).toEqual({
      idleMinutes: 0,
      lastEvent: 'none',
      openTool: null,
    });

    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(3 * MIN);
    expect(h.tracker.facts(SESSION)).toEqual({
      idleMinutes: 3,
      lastEvent: 'none',
      openTool: null,
    });

    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-f' }, h.now()),
    );
    h.advance(4 * MIN + 30 * SEC);
    expect(h.tracker.facts(SESSION)).toEqual({
      idleMinutes: 4,
      lastEvent: 'PreToolUse',
      openTool: 'Bash',
    });

    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PostToolUse', { tool_name: 'Bash', tool_use_id: 'tu-f' }, h.now()),
    );
    expect(h.tracker.facts(SESSION)).toEqual({
      idleMinutes: 0,
      lastEvent: 'PostToolUse',
      openTool: null,
    });
  });

  it('PermissionDenied removes the denied tool call and does not delay stalling', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope(
        'PreToolUse',
        { tool_name: 'Bash', tool_use_id: 'tu-denied', tool_timeout_ms: 300_000 },
        h.now(),
      ),
    );
    expect(h.tracker.facts(SESSION).openTool).toBe('Bash');

    h.advance(5 * SEC);
    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PermissionDenied', { tool_name: 'Bash', tool_use_id: 'tu-denied' }, h.now()),
    );
    expect(h.tracker.facts(SESSION).openTool).toBeNull();

    h.advance(10 * MIN - 1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.advance(1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]?.toolName).toBeNull();
  });

  it('SessionEnd clears open tool calls', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-end' }, h.now()),
    );
    expect(h.tracker.facts(SESSION).openTool).toBe('Bash');

    h.tracker.onEnvelope(SESSION, makeEnvelope('SessionEnd', {}, h.now()));
    expect(h.tracker.facts(SESSION).openTool).toBeNull();
  });

  it('re-stalling without a new hook event emits a unique derivedId', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
    const firstId = h.opened[0]?.derivedId;

    // Blocking case closes stalled, then clears in the same millisecond without a hook event.
    h.tracker.onBlockingCases(SESSION, 1);
    expect(h.closed).toHaveLength(1);
    h.tracker.onBlockingCases(SESSION, 0);
    h.tracker.tick();
    expect(h.opened).toHaveLength(2);
    expect(h.opened[1]?.derivedId).toBe(`${firstId ?? ''}:2`);

    // Power resume after a close starts a new epoch based on resumedAt.
    h.tracker.onBlockingCases(SESSION, 1);
    h.tracker.onPowerResume();
    const resumedAtIso = new Date(h.now()).toISOString();
    h.tracker.onBlockingCases(SESSION, 0);
    h.tracker.tick();
    expect(h.opened).toHaveLength(2);

    h.advance(10 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(3);
    expect(h.opened[2]?.derivedId).toBe(`stall:${resumedAtIso}`);
  });

  describe('idle/missing to busy transitions do not immediately false-stall', () => {
    it('Stop then idle for 15 min then busy does not stall until 10 min after becoming busy', () => {
      const h = makeHarness();
      h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', {}, h.now()));
      h.advance(1 * SEC);
      h.tracker.onObserved(SESSION, { state: 'done', status: 'idle', waitingFor: null });

      h.advance(15 * MIN);
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(9 * MIN + 59 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
    });

    it('busy -> idle -> 15 min -> busy does not stall immediately', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.advance(2 * MIN);
      h.tracker.onObserved(SESSION, { state: 'done', status: 'idle', waitingFor: null });

      h.advance(15 * MIN);
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(10 * MIN - 1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(1 * SEC);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
    });

    it('onEnvelope while idle followed by onObserved(busy) counts from that newer lastEventAt', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onObserved(SESSION, { state: 'done', status: 'idle', waitingFor: null });

      h.advance(5 * MIN);
      h.tracker.onEnvelope(SESSION, makeEnvelope('UserPromptSubmit', {}, h.now()));

      h.advance(4 * MIN);
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });

      h.advance(6 * MIN);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
      expect(h.opened[0]?.input).toEqual({
        idleMinutes: 10,
        lastEvent: 'UserPromptSubmit',
        openTool: null,
      });
    });

    it('missing clears bgRunning and does not immediately stall when returning busy later', () => {
      const h = makeHarness();
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', { background_running: 1 }, h.now()));
      h.tracker.onObserved(SESSION, 'missing');

      h.advance(15 * MIN);
      h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
      h.tracker.tick();
      expect(h.opened).toHaveLength(0);

      h.advance(10 * MIN);
      h.tracker.tick();
      expect(h.opened).toHaveLength(1);
    });
  });

  it('power resume interacts accurately with an open Bash call limitEndsAt', () => {
    // limitEndsAt before resumedAt: stalls 10 min after resumedAt.
    const h1 = makeHarness();
    h1.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h1.tracker.onEnvelope(
      SESSION,
      makeEnvelope(
        'PreToolUse',
        { tool_name: 'Bash', tool_use_id: 'tu-r1', tool_timeout_ms: 60_000 },
        h1.now(),
      ),
    );
    h1.advance(5 * MIN);
    h1.tracker.onPowerResume();
    h1.advance(9 * MIN + 59 * SEC);
    h1.tracker.tick();
    expect(h1.opened).toHaveLength(0);
    h1.advance(1 * SEC);
    h1.tracker.tick();
    expect(h1.opened).toHaveLength(1);

    // limitEndsAt after resumedAt: stalls 10 min after limitEndsAt.
    const h2 = makeHarness();
    h2.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h2.tracker.onEnvelope(
      SESSION,
      makeEnvelope(
        'PreToolUse',
        { tool_name: 'Bash', tool_use_id: 'tu-r2', tool_timeout_ms: 300_000 },
        h2.now(),
      ),
    );
    h2.advance(1 * MIN);
    h2.tracker.onPowerResume();
    h2.advance(4 * MIN + 10 * MIN - 1 * SEC);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(0);
    h2.advance(1 * SEC);
    h2.tracker.tick();
    expect(h2.opened).toHaveLength(1);
  });

  it('facts() resets after forget and forget is idempotent', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PreToolUse', { tool_name: 'Bash', tool_use_id: 'tu-fg' }, h.now()),
    );
    h.advance(12 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);

    h.tracker.forget(SESSION);
    expect(h.closed).toHaveLength(1);
    expect(h.tracker.facts(SESSION)).toEqual({
      idleMinutes: 0,
      lastEvent: 'none',
      openTool: null,
    });

    // Idempotent second forget.
    h.tracker.forget(SESSION);
    expect(h.closed).toHaveLength(1);
  });

  it('a Stop with a running background task, then a PreToolUse, stalls 10 min after the PreToolUse', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(SESSION, makeEnvelope('Stop', { background_running: 1 }, h.now()));
    h.advance(30 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);

    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope('PreToolUse', { tool_name: 'Read', tool_use_id: 'tu-read' }, h.now()),
    );
    h.advance(10 * MIN - 1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);
    h.advance(1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
  });

  it('clamps tool_timeout_ms to the 10 min Bash maximum', () => {
    const h = makeHarness();
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onEnvelope(
      SESSION,
      makeEnvelope(
        'PreToolUse',
        { tool_name: 'Bash', tool_use_id: 'tu-huge', tool_timeout_ms: 3_600_000 },
        h.now(),
      ),
    );
    h.advance(20 * MIN - 1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(0);
    h.advance(1 * SEC);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
  });

  it('a throwing closeDerived never reaches the caller and is logged', () => {
    const h = makeHarness(T0, {
      closeDerived: () => {
        throw new Error('close boom');
      },
    });
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(1);
    expect(() => {
      h.tracker.onEnvelope(SESSION, makeEnvelope('Notification', {}, h.now()));
    }).not.toThrow();
    expect(h.logs).toEqual(['Stall tracker: closing a stalled case failed: close boom']);
    // The flag is reset: the next stall opens again.
    h.advance(10 * MIN);
    h.tracker.tick();
    expect(h.opened).toHaveLength(2);
  });

  it('a throwing openDerived for one session does not stop the others and a later tick retries', () => {
    let failFor: string | null = SESSION;
    const h = makeHarness(T0, {
      openDerived: (req) => {
        if (req.sessionId === failFor) throw new Error('open boom');
        return Promise.resolve(null);
      },
    });
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.tracker.onObserved(SESSION_2, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    expect(() => {
      h.tracker.tick();
    }).not.toThrow();
    expect(vi.mocked(h.cases.openDerived)).toHaveBeenCalledTimes(2);
    expect(h.logs).toEqual(['Stall tracker: opening a stalled case failed: open boom']);

    failFor = null;
    h.tracker.tick();
    expect(vi.mocked(h.cases.openDerived)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(h.cases.openDerived).mock.calls[2]?.[0].sessionId).toBe(SESSION);
  });

  it('a rejected openDerived resets the open flag so a later tick retries', async () => {
    let reject = true;
    const h = makeHarness(T0, {
      openDerived: () =>
        reject ? Promise.reject(new Error('open rejected')) : Promise.resolve(null),
    });
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.logs).toEqual(['Stall tracker: opening a stalled case failed: open rejected']);
    reject = false;
    h.tracker.tick();
    expect(vi.mocked(h.cases.openDerived)).toHaveBeenCalledTimes(2);
  });

  it('forget drops the emitted-key memory of the session', () => {
    const h = makeHarness();
    h.tracker.onEnvelope(SESSION, makeEnvelope('Notification', {}, h.now()));
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    const first = h.opened[0]?.derivedId;
    expect(first).toBeDefined();

    h.tracker.forget(SESSION);
    h.setTime(T0);
    h.tracker.onEnvelope(SESSION, makeEnvelope('Notification', {}, h.now()));
    h.tracker.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    h.advance(10 * MIN);
    h.tracker.tick();
    expect(vi.mocked(h.cases.openDerived)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.cases.openDerived).mock.calls[1]?.[0].derivedId).toBe(first);
  });
});
