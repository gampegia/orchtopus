// Task 21: the client state built from the stream equals the snapshot (spec 4.7). A client that
// connects gets the snapshot, then every published message; at any moment a fresh
// `GET /v1/state` must say the same thing, count included.
import { afterEach, describe, expect, it } from 'vitest';
import type { AppSnapshot, StreamMessage } from '../../shared/api-types';
import type { CaseSignalKind } from '../../shared/cases';
import {
  applyStreamMessage,
  initialClientState,
  type ClientState,
} from '../../shared/client-state';
import { hashToolInput } from '../../shared/hash';
import { caseSnapshotFields } from '../app-context';
import { HttpError } from './router';
import { hookCaller, startTestApi, type TestApi } from './testing';
import {
  makeCaseHarness,
  nonce,
  OTHER_SESSION,
  SESSION,
  WORKTREE,
  type CaseHarness,
} from '../cases/testing';
import { HOLD_DEADLINE_S, HOLD_MS } from '../timings';

/** A small seeded PRNG (mulberry32): the same seed gives the same sequence. */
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

let h: CaseHarness;
let api: TestApi;
let ready = true;

afterEach(async () => {
  await api.stop();
  h.close();
});

async function start(isReady: boolean): Promise<void> {
  ready = isReady;
  h = makeCaseHarness({ ready: () => ready });
  const base = initialClientState();
  const snapshot = (): AppSnapshot => ({ ...base, ready, ...caseSnapshotFields(h.service) });
  api = await startTestApi({ snapshot, ready });
}

async function fetchSnapshot(): Promise<AppSnapshot> {
  const res = await api.request('/v1/state');
  expect(res.status).toBe(200);
  return (await res.json()) as AppSnapshot;
}

function expectEqual(client: ClientState, snapshot: AppSnapshot, label: string): void {
  expect(client.cases, `${label}: cases`).toEqual(snapshot.cases);
  expect(client.needsYou, `${label}: needsYou`).toEqual(snapshot.needsYou);
  expect(client.notices, `${label}: notices`).toEqual(snapshot.notices);
}

describe('stream equals snapshot', () => {
  it('after each of 200 seeded case events the client state from stream messages equals GET /v1/state, cases and needsYou included', async () => {
    await start(true);
    const rand = prng(21);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    // The client connects: it gets the snapshot, then follows the stream.
    let client = applyStreamMessage(initialClientState(), {
      v: 1,
      kind: 'snapshot',
      snapshot: await fetchSnapshot(),
    });
    let seen = h.published.length;
    const follow = (): StreamMessage[] => {
      const fresh = h.published.slice(seen);
      seen = h.published.length;
      for (const message of fresh) client = applyStreamMessage(client, message);
      return fresh;
    };
    expectEqual(client, await fetchSnapshot(), 'connect');

    const liveIds = (): string[] => {
      const inbox = h.service.inbox();
      return [...inbox.needsYou, ...inbox.fyi].map((c) => c.id);
    };
    /** Case id -> the session and nonce of the asker that opened it. */
    const askers = new Map<string, [string, string]>();
    let counter = 0;
    const unique = (): string => `${String(counter++)}-${nonce()}`;
    const signals: CaseSignalKind[] = [
      'terminal-answer',
      'request-closed',
      'tool-finished',
      'next-turn',
      'turn-stopped',
      'idle-without-stop',
      'session-gone',
    ];
    let published = 0;
    let steps = 0;
    while (steps < 200) {
      const session = rand() < 0.8 ? SESSION : OTHER_SESSION;
      const choice = rand();
      try {
        if (choice < 0.18) {
          const req = h.permission({ sessionId: session, command: `npm test -- ${unique()}` });
          const opened = await h.service.open(req, hookCaller(session));
          if (opened.status === 'open') askers.set(opened.caseId, [session, req.askerNonce]);
        } else if (choice < 0.34) {
          const req = h.danger({
            sessionId: session,
            command: `git push --force origin ${unique()}`,
          });
          const opened = await h.service.open(req, hookCaller(session));
          if (opened.status === 'open') askers.set(opened.caseId, [session, req.askerNonce]);
        } else if (choice < 0.4) {
          await h.service.open(
            h.permission({ kind: 'question', sessionId: session, command: unique() }),
            hookCaller(session),
          );
        } else if (choice < 0.5) {
          const kind = pick(['auto-block', 'auto-paused', 'stalled'] as const);
          await h.service.openDerived({
            sessionId: session,
            kind,
            derivedId: `${kind}:${unique()}`,
            toolName: kind === 'auto-block' ? 'Bash' : null,
            input: kind === 'auto-block' ? { command: `rm -rf build-${unique()}` } : null,
            facts: { title: kind },
            counted: rand() < 0.7,
          });
        } else if (choice < 0.72) {
          const id = liveIds().length > 0 ? pick(liveIds()) : null;
          if (id !== null) {
            const decision = pick([
              { kind: 'allow' as const },
              { kind: 'deny' as const, note: 'Use the dry run.', stop: false },
              { kind: 'dismiss' as const },
            ]);
            await h.service.decide(id, { decision, holdMs: HOLD_MS });
            // The asker picks the answer up: that is the delivery.
            const asker = askers.get(id);
            if (asker !== undefined && rand() < 0.7) {
              await h.service.poll(
                id,
                { sessionId: asker[0], nonce: asker[1], waitSeconds: 0 },
                new AbortController().signal,
              );
            }
          }
        } else if (choice < 0.88) {
          h.service.signal({
            origin: rand() < 0.5 ? 'app' : 'hook',
            sessionId: session,
            kind: pick(signals),
          });
        } else if (choice < 0.94) {
          h.advance(HOLD_DEADLINE_S + 1);
          h.service.sweep();
        } else {
          h.service.signal({
            origin: 'hook',
            sessionId: session,
            kind: 'tool-finished',
            toolUseId: `toolu_${nonce()}`,
            inputHash: hashToolInput('Bash', { command: 'git push --force origin main' }),
            cwd: WORKTREE,
          });
        }
      } catch (error) {
        // A refused decision (409, 422) is a legal step too; nothing it did may differ. Any
        // other failure is a bug of the code under test, not a step.
        if (!(error instanceof HttpError) || (error.status !== 409 && error.status !== 422)) {
          throw error;
        }
      }
      const fresh = follow();
      published += fresh.length;
      steps += 1;
      expectEqual(client, await fetchSnapshot(), `step ${String(steps)}`);
    }
    // The run really changed things.
    expect(published).toBeGreaterThan(200);
    expect(client.cases.length).toBeGreaterThan(5);
    expect(new Set(client.cases.map((c) => c.state)).size).toBeGreaterThan(2);
  });

  it('before ready needsYou is known: false', async () => {
    await start(false);
    let client = applyStreamMessage(initialClientState(), {
      v: 1,
      kind: 'snapshot',
      snapshot: await fetchSnapshot(),
    });
    expect(client.needsYou).toEqual({ known: false, count: 0 });
    let seen = h.published.length;
    // Cases the app derives before ready (spool import, derived cards) never show a count of 0.
    await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: `stall:${nonce()}`,
      toolName: null,
      input: null,
      facts: { title: 'stalled' },
      counted: true,
    });
    for (const message of h.published.slice(seen)) client = applyStreamMessage(client, message);
    seen = h.published.length;
    expect(client.needsYou).toEqual({ known: false, count: 0 });
    const snapshot = await fetchSnapshot();
    expect(snapshot.ready).toBe(false);
    expect(snapshot.needsYou).toEqual({ known: false, count: 0 });
    // The first case change after ready carries the known count.
    ready = true;
    api.setReady(true);
    await h.service.openDerived({
      sessionId: SESSION,
      kind: 'stalled',
      derivedId: `stall:${nonce()}`,
      toolName: null,
      input: null,
      facts: { title: 'stalled again' },
      counted: true,
    });
    for (const message of h.published.slice(seen)) client = applyStreamMessage(client, message);
    expect(client.needsYou).toEqual({ known: true, count: 2 });
    expect((await fetchSnapshot()).needsYou).toEqual({ known: true, count: 2 });
  });
});
