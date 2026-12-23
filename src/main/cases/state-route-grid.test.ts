// Task 21: the state x route grid (spec 4.7). It is built from the one transition table
// (`CASE_TRANSITIONS`, spec 1.1) and the one route table (`ROUTES`, spec 1.2, 1.6), so a new row
// or route without a test here fails by itself.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseSignalKind, CaseKind, CaseState, CloseSignal } from '../../shared/cases';
import { CASE_TRANSITIONS } from '../../shared/cases';
import { ROUTES, type RouteSpec } from '../../shared/capabilities';
import type { AuditEntry } from '../../shared/events';
import type { HookEnvelope } from '../../shared/hook-envelope';
import { hashToolInput } from '../../shared/hash';
import type { ParkRecord } from '../../shared/park-record';
import { coalesceAudit } from '../api/audit';
import { createCaseRoutes } from '../api/routes/cases';
import { HttpError, type RouteHandler, type RouteTable } from '../api/router';
import { hookCaller, startTestApi, type TestApi } from '../api/testing';
import { HOLD_DEADLINE_S, HOLD_MS, REJOIN_S } from '../timings';
import { createCaseSignals } from './signals';
import { assertTransition } from './transitions';
import {
  makeCaseHarness,
  nonce,
  OTHER_SESSION,
  PROJECT,
  SESSION,
  WORKTREE,
  type CaseHarness,
} from './testing';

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

const STATES: readonly CaseState[] = ['open', 'decided', 'closed-elsewhere', 'parked'];
const KINDS: readonly CaseKind[] = [
  'permission',
  'question',
  'danger',
  'auto-block',
  'auto-paused',
  'stalled',
];
const ALLOW = { decision: { kind: 'allow' as const }, holdMs: HOLD_MS };
const DENY = { decision: { kind: 'deny' as const, note: null, stop: false }, holdMs: null };
const IDLE = { state: 'working', status: 'idle', waitingFor: null } as const;

/** The events that belong to the decision core; hook and session events are noise here. */
const CORE_PREFIX = /^(case|release|integrity|audit)\./;

let h: CaseHarness;

beforeEach(() => {
  h = makeCaseHarness();
});

afterEach(() => {
  h.close();
});

function coreEvents(): string[] {
  return h.events().flatMap((e) => (CORE_PREFIX.test(e.type) ? [e.type] : []));
}

async function openCase(req = h.danger()): Promise<string> {
  const opened = await h.service.open(req, hookCaller(req.sessionId));
  if (opened.status !== 'open') throw new Error(`not open: ${opened.status}`);
  return opened.caseId;
}

function poll(caseId: string, askerNonce: string) {
  return h.service.poll(
    caseId,
    { sessionId: SESSION, nonce: askerNonce, waitSeconds: 0 },
    new AbortController().signal,
  );
}

function parkRecord(over: Partial<ParkRecord> = {}): ParkRecord {
  return {
    v: 1,
    id: `park-${nonce()}`,
    at: h.now().toISOString(),
    sessionId: SESSION,
    cwd: WORKTREE,
    tool: 'Bash',
    toolUseId: `toolu_${nonce()}`,
    inputHash: hashToolInput('Bash', { command: 'git push --force origin main' }),
    commandRedacted: 'git push --force origin main',
    ruleIds: ['force-push'],
    source: 'helper',
    reason: 'deadline',
    ...over,
  };
}

/** Brings a fresh danger case into the state. Returns the case id and the asker's request. */
async function dangerIn(state: CaseState, command = 'git push --force origin main') {
  const req = h.danger({ command });
  const caseId = await openCase(req);
  if (state === 'parked') {
    h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
  } else if (state === 'decided') {
    await h.service.decide(caseId, ALLOW);
  } else if (state === 'closed-elsewhere') {
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
  }
  expect(h.service.get(caseId)?.state).toBe(state);
  return { caseId, req };
}

let rowReq: ReturnType<CaseHarness['permission']>;
let parkedRecord: ParkRecord;
const parkIdOfRow1 = 'park-grid-row-1';

interface Row {
  /** The row number of the spec 1.1 table (1 to 13). */
  row: number;
  label: string;
  from: CaseState | 'none';
  to: CaseState;
  /** The `case.*`, `release.*` and `integrity.*` events the row appends, in order. */
  events: string[];
  /** Sets the situation up; returns what `run` needs. */
  setup: () => Promise<string>;
  /** Plays the signal of the row. */
  run: (caseId: string) => Promise<void>;
}

const ROWS: Row[] = [
  {
    row: 1,
    label: 'a spooled danger request is imported',
    from: 'none',
    to: 'parked',
    events: ['case.opened'],
    setup: () => Promise.resolve(`parked-${parkIdOfRow1}`),
    run: () => {
      h.service.importParked([parkRecord({ id: parkIdOfRow1 })]);
      return Promise.resolve();
    },
  },
  {
    row: 2,
    label: 'the user decides (a permission, delivered to its asker)',
    from: 'open',
    to: 'decided',
    events: ['case.decided', 'case.delivered'],
    setup: async () => {
      const req = h.permission();
      rowReq = req;
      return openCase(req);
    },
    run: async (caseId) => {
      await h.service.decide(caseId, { decision: { kind: 'allow' }, holdMs: null });
      await poll(caseId, rowReq.askerNonce);
    },
  },
  ...(['permission', 'question', 'auto-block', 'stalled'] as const).map((kind): Row => ({
    row: 3,
    label: `a ${kind} case closes elsewhere on a terminal answer`,
    from: 'open',
    to: 'closed-elsewhere',
    events: ['case.closed'],
    setup: async () => {
      if (kind === 'permission' || kind === 'question') {
        return openCase(h.permission({ kind }));
      }
      return h.derived(kind).caseId;
    },
    run: () => {
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
      return Promise.resolve();
    },
  })),
  {
    row: 4,
    label: "a danger asker's deadline passes",
    from: 'open',
    to: 'parked',
    events: ['case.parked'],
    setup: () => openCase(),
    run: () => {
      h.advance(HOLD_DEADLINE_S);
      h.service.sweep();
      return Promise.resolve();
    },
  },
  ...(['idle-without-stop', 'next-turn'] as const).map((signal): Row => ({
    row: 5,
    label: `a danger asker is gone (${signal})`,
    from: 'open',
    to: 'parked',
    events: ['case.parked'],
    setup: () => openCase(),
    run: () => {
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: signal });
      return Promise.resolve();
    },
  })),
  {
    row: 6,
    label: 'a danger asker does not rejoin after an app restart',
    from: 'open',
    to: 'parked',
    events: ['case.parked'],
    setup: async () => {
      const caseId = await openCase();
      h.restart();
      return caseId;
    },
    run: () => {
      h.advance(REJOIN_S);
      h.service.sweep();
      return Promise.resolve();
    },
  },
  {
    row: 7,
    label: 'the asker re-sends its request for a parked case',
    from: 'parked',
    to: 'open',
    events: ['case.reopened'],
    setup: async () => {
      const record = parkRecord();
      parkedRecord = record;
      h.service.importParked([record]);
      return Promise.resolve(`parked-${record.id}`);
    },
    run: async () => {
      await h.service.open(h.danger({ toolUseId: parkedRecord.toolUseId }), hookCaller(SESSION));
    },
  },
  ...(['open', 'parked'] as const).map((state): Row => ({
    row: 8,
    label: `PostToolUse of a call without a used release (${state})`,
    from: state,
    to: state,
    events: ['integrity.changed'],
    setup: async () => {
      const { caseId, req } = await dangerIn(state);
      rowReq = req;
      return caseId;
    },
    run: () => {
      h.service.signal({
        origin: 'hook',
        sessionId: SESSION,
        kind: 'tool-finished',
        toolUseId: rowReq.toolUseId ?? '',
      });
      return Promise.resolve();
    },
  })),
  ...(['open', 'parked'] as const).map((state): Row => ({
    row: 9,
    label: `the session is gone (${state} danger case)`,
    from: state,
    to: 'closed-elsewhere',
    events: ['case.closed'],
    setup: async () => (await dangerIn(state)).caseId,
    run: () => {
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
      return Promise.resolve();
    },
  })),
  {
    row: 10,
    label: 'the user decides a parked case (allow: a release, then the PTY turn)',
    from: 'parked',
    to: 'decided',
    events: ['case.decided', 'release.created', 'case.delivered'],
    setup: async () => (await dangerIn('parked')).caseId,
    run: async (caseId) => {
      h.observe(SESSION, IDLE);
      await h.service.decide(caseId, ALLOW);
      h.service.sweep();
      h.submitTyped(SESSION);
    },
  },
  {
    row: 11,
    label: 'a retry of a parked command is denied at once and counted',
    from: 'parked',
    to: 'parked',
    events: ['case.joined'],
    setup: async () => (await dangerIn('parked')).caseId,
    run: async () => {
      const answer = await h.service.open(h.danger(), hookCaller(SESSION));
      expect(answer.status).toBe('answered');
    },
  },
  {
    row: 12,
    label: "a retry of a denied call before the user's next turn is denied at once",
    from: 'decided',
    to: 'decided',
    events: ['case.joined'],
    setup: async () => {
      const caseId = await openCase();
      await h.service.decide(caseId, DENY);
      return caseId;
    },
    run: async () => {
      h.advance(5);
      const answer = await h.service.open(h.danger(), hookCaller(SESSION));
      expect(answer.status).toBe('answered');
    },
  },
  {
    row: 13,
    label: 'an app restart with an allowed release that was never used',
    from: 'decided',
    to: 'decided',
    events: ['release.expired'],
    setup: async () => (await dangerIn('decided')).caseId,
    run: () => {
      h.restart();
      return Promise.resolve();
    },
  },
];

describe('the transition table (spec 1.1)', () => {
  it('every row of the 1.1 table gives its target state and exactly the events the row names', async () => {
    expect([...new Set(ROWS.map((r) => r.row))].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 13 }, (_, i) => i + 1),
    );
    for (const row of ROWS) {
      // Each row on a fresh harness, so the events of one row never hide those of another.
      h.close();
      h = makeCaseHarness();
      const caseId = await row.setup();
      const stateBefore = h.service.get(caseId)?.state;
      if (row.from === 'none') expect(h.service.get(caseId), row.label).toBeUndefined();
      else expect(stateBefore, `${row.label}: from`).toBe(row.from);
      const before = coreEvents();
      await row.run(caseId);
      expect(coreEvents().slice(before.length), row.label).toEqual(row.events);
      expect(h.service.get(caseId)?.state, `${row.label}: to`).toBe(row.to);
    }
  });

  it('every pair outside the table is refused with 409 and appends no event', async () => {
    const outside = STATES.flatMap((from) =>
      STATES.filter((to) => !CASE_TRANSITIONS[from].includes(to)).map((to) => [from, to] as const),
    );
    // open -> open, decided -> open | parked | closed-elsewhere, closed-elsewhere -> anything.
    expect(outside).toHaveLength(8);
    const signals: (CloseSignal | undefined)[] = [
      undefined,
      'request-closed',
      'terminal-answer',
      'tool-finished',
      'next-turn',
      'turn-stopped',
      'session-gone',
      'idle-without-stop',
      'restart',
    ];
    for (const [from, to] of outside) {
      for (const kind of KINDS) {
        for (const origin of ['app', 'hook'] as const) {
          for (const signal of signals) {
            let error: unknown = null;
            try {
              assertTransition(from, to, { kind, origin, ...(signal ? { signal } : {}) });
            } catch (caught) {
              error = caught;
            }
            expect(error, `${from} -> ${to} ${kind} ${origin} ${String(signal)}`).toBeInstanceOf(
              HttpError,
            );
            expect((error as HttpError).status).toBe(409);
          }
        }
      }
    }
    // Through the service: a final case takes no decision and no signal appends an event.
    for (const from of ['decided', 'closed-elsewhere'] as const) {
      const { caseId } = await dangerIn(from);
      const caseEvents = h.events().filter((e) => e.type.startsWith('case.')).length;
      const other = from === 'decided' ? DENY : ALLOW;
      await expect(h.service.decide(caseId, other)).rejects.toMatchObject({ status: 409 });
      await expect(
        h.service.decide(caseId, {
          decision: { kind: 'deny', note: 'x', stop: true },
          holdMs: null,
        }),
      ).rejects.toMatchObject({ status: 409 });
      const kinds: CaseSignalKind[] = [
        'request-closed',
        'terminal-answer',
        'tool-finished',
        'next-turn',
        'turn-stopped',
        'idle-without-stop',
        'session-gone',
      ];
      for (const kind of kinds) {
        const n = h.events().length;
        h.service.signal({ origin: 'app', sessionId: SESSION, kind });
        // A gone session may still end a release (`release.expired`); no case event follows.
        const added = h
          .events()
          .slice(n)
          .map((e) => e.type);
        expect(
          added.filter((type) => type !== 'release.expired'),
          `${from} ${kind}`,
        ).toEqual([]);
      }
      expect(h.events().filter((e) => e.type.startsWith('case.'))).toHaveLength(caseEvents);
      expect(h.service.get(caseId)?.state).toBe(from);
    }
  });

  it('no kind but danger can be parked or unparked', () => {
    for (const kind of KINDS.filter((k) => k !== 'danger')) {
      for (const [from, to] of [
        ['open', 'parked'],
        ['parked', 'open'],
        ['parked', 'decided'],
        ['parked', 'closed-elsewhere'],
      ] as const) {
        expect(() => {
          assertTransition(from, to, { kind, origin: 'app', signal: 'session-gone' });
        }, `${kind} ${from} -> ${to}`).toThrow(HttpError);
      }
    }
  });
});

// The route grid ---------------------------------------------------------------------------

let api: TestApi;
let executed: string[];

/** A stub for every route the case routes and the core do not serve; it records its calls. */
function stubFor(spec: RouteSpec): RouteHandler {
  return () => {
    executed.push(`${spec.method} ${spec.path}`);
    return Promise.resolve({ status: 200, body: {} });
  };
}

async function startGrid(ready = true): Promise<void> {
  executed = [];
  const audit = coalesceAudit(h.deps.audit, { now: () => h.now().getTime() });
  const real = createCaseRoutes({
    cases: h.service,
    store: h.store,
    keys: h.keys,
    classify: () => Promise.resolve({ kind: 'hold', ruleIds: ['force-push'] }),
    clock: h.now,
    audit,
    rulesVersion: '1.0.0',
  });
  const routes: RouteTable = {};
  for (const spec of ROUTES) {
    const key = `${spec.method} ${spec.path}`;
    // Served by the server itself or by startTestApi's core routes.
    if (
      ['GET /v1/hello', 'POST /v1/token/renew', 'GET /v1/health', 'GET /v1/state'].includes(key)
    ) {
      continue;
    }
    routes[key] = real[key] ?? stubFor(spec);
  }
  api = await startTestApi({ routes, audit, ready });
}

const JSON_HEADERS = { 'content-type': 'application/json' };

/** The URL path of a route for a case; the answer route gets its query. */
function pathOf(spec: RouteSpec, caseId: string, askerNonce: string): string {
  const path = spec.path.replace(':id', encodeURIComponent(caseId));
  return spec.path === '/v1/cases/:id/answer' ? `${path}?nonce=${askerNonce}&waitSeconds=0` : path;
}

function init(spec: RouteSpec): RequestInit {
  return spec.method === 'GET' ? {} : { method: spec.method, headers: JSON_HEADERS, body: '{}' };
}

type Presenter = 'none' | 'ui' | 'hook-own' | 'hook-other';

function send(
  presenter: Presenter,
  spec: RouteSpec,
  caseId: string,
  askerNonce: string,
): Promise<Response> {
  const path = pathOf(spec, caseId, askerNonce);
  switch (presenter) {
    case 'none':
      return fetch(api.url(path), init(spec));
    case 'ui':
      return api.request(path, init(spec));
    case 'hook-own':
      return api.hookRequest(SESSION, path, init(spec));
    case 'hook-other':
      return api.hookRequest(OTHER_SESSION, path, init(spec));
  }
}

/** Posts a decision body as the UI does. */
function decideByApi(caseId: string, body: unknown): Promise<Response> {
  return api.request(`/v1/cases/${caseId}/decision`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

const audits = (): AuditEntry[] => h.events('audit.refused').map((e) => e.payload as AuditEntry);

describe('the route grid (spec 1.2, 1.6)', () => {
  afterEach(async () => {
    await api.stop();
  });

  it('a hook token on a ui route gets 403 and one audit.refused, the case stays open and no case opens elsewhere (Review Focus 3); another session id gets 403', async () => {
    await startGrid();
    const req = h.danger();
    const caseId = await openCase(req);
    for (const state of ['open', 'parked'] as const) {
      if (state === 'parked') {
        h.service.signal({ origin: 'hook', sessionId: SESSION, kind: 'next-turn' });
      }
      for (const spec of ROUTES.filter((s) => s.capability === 'ui')) {
        for (const presenter of ['hook-own', 'hook-other'] as const) {
          // The fake clock moves on: audit.refused is coalesced per route, presenter and reason
          // for 60 s (Task 4).
          h.advance(61);
          const opened = h.events('case.opened').length;
          const known = h.events().length;
          const auditBefore = audits().length;
          executed.length = 0;
          const res = await send(presenter, spec, caseId, req.askerNonce);
          const route = `${spec.method} ${spec.path}`;
          expect(res.status, `${route} ${presenter} ${state}`).toBe(403);
          const written = audits().slice(auditBefore);
          expect(written, `${route} ${presenter}`).toEqual([
            {
              route,
              presented: 'hook',
              sessionId: presenter === 'hook-own' ? SESSION : OTHER_SESSION,
              reason: 'hook token on a ui route',
            },
          ]);
          expect(executed, `${route}: the handler never ran`).toEqual([]);
          expect(h.events('case.opened'), route).toHaveLength(opened);
          // Nothing but that one audit event happened.
          expect(h.events().length - known, route).toBe(1);
          expect(h.service.get(caseId)?.state).toBe(state);
        }
      }
    }
  });

  it('no token gets 401, a ui token on a hook route gets 403 and one audit.refused, and the none route answers', async () => {
    await startGrid();
    const req = h.permission();
    const caseId = await openCase(req);
    for (const spec of ROUTES) {
      h.advance(61);
      const route = `${spec.method} ${spec.path}`;
      const known = audits().length;
      const anonymous = await send('none', spec, caseId, req.askerNonce);
      if (spec.capability === 'none') expect(anonymous.status, route).not.toBe(401);
      else expect(anonymous.status, `${route} without a token`).toBe(401);
      expect(audits().length, `${route}: 401 writes no audit`).toBe(known);
      if (spec.capability === 'hook') {
        const res = await send('ui', spec, caseId, req.askerNonce);
        expect(res.status, `${route} with the ui token`).toBe(403);
        expect(audits().slice(known), route).toEqual([
          { route, presented: 'ui', sessionId: null, reason: 'ui token on a hook route' },
        ]);
      }
      if (spec.capability === 'ui') {
        const res = await send('ui', spec, caseId, req.askerNonce);
        expect([401, 403], `${route} with the ui token`).not.toContain(res.status);
      }
    }
    // A hook token on a hook route passes the capability check.
    for (const spec of ROUTES.filter((s) => s.capability === 'hook')) {
      const res = await send('hook-own', spec, caseId, req.askerNonce);
      expect([401, 403], `${spec.method} ${spec.path}`).not.toContain(res.status);
    }
  });

  it('a hook token cannot open a case for, or poll a case of, another session', async () => {
    await startGrid();
    const req = h.permission();
    const caseId = await openCase(req);
    const opened = h.events('case.opened').length;
    const asOther = await api.hookRequest(OTHER_SESSION, '/v1/cases', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(h.permission({ command: 'npm test' })),
    });
    expect(asOther.status).toBe(403);
    h.advance(61);
    const poll403 = await api.hookRequest(
      OTHER_SESSION,
      `/v1/cases/${caseId}/answer?nonce=${req.askerNonce}&waitSeconds=0`,
    );
    expect(poll403.status).toBe(403);
    h.advance(61);
    const classify = await api.hookRequest(OTHER_SESSION, '/v1/danger/classify', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        v: 1,
        sessionId: SESSION,
        tool: 'Bash',
        input: { command: 'git push --force origin main' },
        cwd: WORKTREE,
        askerNonce: nonce(),
      }),
    });
    expect(classify.status).toBe(403);
    expect(h.events('case.opened')).toHaveLength(opened);
    expect(h.service.get(caseId)?.state).toBe('open');
    expect(audits().map((a) => a.route)).toEqual(
      expect.arrayContaining([
        'POST /v1/cases',
        'GET /v1/cases/:id/answer',
        'POST /v1/danger/classify',
      ]),
    );
  });

  it('an open whose inputHash does not match its input gets 422 and audit.refused and opens no case', async () => {
    await startGrid();
    const opened = h.events('case.opened').length;
    for (const kind of ['permission', 'danger'] as const) {
      h.advance(61);
      const base = kind === 'danger' ? h.danger() : h.permission();
      const res = await api.hookRequest(SESSION, '/v1/cases', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ ...base, inputHash: '0'.repeat(64) }),
      });
      expect(res.status, kind).toBe(422);
    }
    expect(audits().filter((a) => a.route === 'POST /v1/cases')).toHaveLength(2);
    expect(h.events('case.opened')).toHaveLength(opened);
  });

  it('before ready, 503 routes answer 503 and open routes answer', async () => {
    await startGrid(false);
    const req = h.permission();
    const caseId = await openCase(req);
    for (const spec of ROUTES) {
      const route = `${spec.method} ${spec.path}`;
      const presenters: Presenter[] =
        spec.capability === 'none' ? ['none'] : [spec.capability === 'ui' ? 'ui' : 'hook-own'];
      for (const presenter of presenters) {
        const res = await send(presenter, spec, caseId, req.askerNonce);
        if (spec.beforeReady === '503') expect(res.status, route).toBe(503);
        else expect(res.status, route).not.toBe(503);
      }
    }
    // Unauthorised requests are refused for their token before the ready gate.
    const anonymous = await send(
      'none',
      ROUTES.find((s) => s.path === '/v1/cases') as RouteSpec,
      caseId,
      '',
    );
    expect(anonymous.status).toBe(401);
  });

  it('a decision on a case in every state answers by the table: one final state, 409 otherwise, no event on a 409', async () => {
    await startGrid();
    // [state, body, expected status]
    const grid: [CaseState, unknown, number][] = [
      ['open', DENY, 200],
      ['parked', DENY, 200],
      ['decided', DENY, 409],
      ['closed-elsewhere', DENY, 409],
      ['decided', ALLOW, 200],
      ['closed-elsewhere', ALLOW, 409],
    ];
    for (const [state, body, status] of grid) {
      // A decided case is decided with the other decision first (the same one is a no-op).
      const { caseId } = await dangerIn(state, `git push --force origin case-${nonce()}`);
      const events = h.events().length;
      const res = await decideByApi(caseId, body);
      expect(res.status, `${state} ${JSON.stringify(body)}`).toBe(status);
      if (status === 409) expect(h.events(), state).toHaveLength(events);
      else expect(h.service.get(caseId)?.state).toBe('decided');
    }
    // A hold shorter than the hold time is refused in every state and appends nothing.
    const { caseId } = await dangerIn('open');
    const events = h.events().length;
    const short = await decideByApi(caseId, { decision: { kind: 'allow' }, holdMs: HOLD_MS - 1 });
    expect(short.status).toBe(422);
    expect(h.events()).toHaveLength(events);
  });

  it('an auto-block without its text: allow 422 with the A1 text and nothing logged, dismiss 200', async () => {
    await startGrid();
    const block = h.derived('auto-block', null).caseId;
    const blockEvents = h.events().length;
    const allow = await decideByApi(block, { decision: { kind: 'allow' }, holdMs: null });
    expect(allow.status, 'auto-block, no text × allow').toBe(422);
    expect(await allow.json()).toEqual({
      error: 'The command of this block was not kept. Dismiss it, or run it again in the session.',
      field: 'decision',
    });
    expect(h.events()).toHaveLength(blockEvents);
    const dismiss = await decideByApi(block, { decision: { kind: 'dismiss' }, holdMs: null });
    expect(dismiss.status, 'auto-block, no text × dismiss').toBe(200);
    expect(h.service.get(block)?.state).toBe('decided');
  });

  it('a permission past its deadline: allow, deny and allow-always 409 wait-ended, nothing logged', async () => {
    await startGrid();
    const bodies = [
      { decision: { kind: 'allow' }, holdMs: null },
      DENY,
      { decision: { kind: 'allow-always', rule: 'Bash(npm test)' }, holdMs: null },
    ];
    for (const body of bodies) {
      const caseId = await openCase(h.permission({ command: 'npm test' }));
      h.advance(HOLD_DEADLINE_S);
      const events = h.events().length;
      const res = await decideByApi(caseId, body);
      const row = `permission, past deadline × ${body.decision.kind}`;
      expect(res.status, row).toBe(409);
      expect(await res.json(), row).toEqual({
        error: 'The wait ended before your answer arrived. Answer in the terminal.',
        code: 'wait-ended',
      });
      expect(h.events(), row).toHaveLength(events);
      expect(h.service.get(caseId)?.state, row).toBe('open');
    }
  });

  it('past a deadline, what a card never takes is refused first, and an auto-block has no wait to end', async () => {
    await startGrid();
    const A1 =
      'The command of this block was not kept. Dismiss it, or run it again in the session.';
    const ended = { waitUntil: h.now().toISOString() };
    const permission = await openCase(h.permission());
    const allow = { decision: { kind: 'allow' }, holdMs: null };
    const dismiss = { decision: { kind: 'dismiss' }, holdMs: null };
    const noText = h.derived('auto-block', null, ended).caseId;
    const withText = h.derived('auto-block', 'rm -rf build', ended).caseId;
    h.advance(HOLD_DEADLINE_S);
    // [row, case, body, status, error body or null]
    const grid: [string, string, unknown, number, unknown][] = [
      // The wait check above the 422s would answer 409 here.
      [
        'permission × dismiss',
        permission,
        dismiss,
        422,
        { error: 'Only an auto mode card can be dismissed', field: 'decision' },
      ],
      ['auto-block, no text × allow', noText, allow, 422, { error: A1, field: 'decision' }],
      // The wait check for auto-blocks as well would answer 409 here.
      ['auto-block with text × allow', withText, allow, 200, null],
    ];
    for (const [row, caseId, body, status, error] of grid) {
      const events = h.events().length;
      const res = await decideByApi(caseId, body);
      expect(res.status, row).toBe(status);
      if (error === null) continue;
      expect(await res.json(), row).toEqual(error);
      expect(h.events(), row).toHaveLength(events);
    }
  });

  it('a permission closed by session-removed × allow and deny: 409 without wait-ended, nothing logged', async () => {
    await startGrid();
    for (const body of [{ decision: { kind: 'allow' }, holdMs: null }, DENY]) {
      const caseId = await openCase(h.permission());
      h.store.append({
        id: randomUUID(),
        type: 'case.closed',
        at: h.now().toISOString(),
        sessionId: SESSION,
        projectId: PROJECT,
        payload: { caseId, signal: 'session-removed' },
      });
      expect(h.service.get(caseId)?.state).toBe('closed-elsewhere');
      // Past the deadline as well: a closed case keeps its own refusal.
      h.advance(HOLD_DEADLINE_S);
      const events = h.events().length;
      const res = await decideByApi(caseId, body);
      expect(res.status, body.decision.kind).toBe(409);
      expect(await res.json()).toEqual({ error: 'Already answered in the terminal' });
      expect(h.events()).toHaveLength(events);
    }
  });
});

describe('a closed answer on a danger case', () => {
  it('closed on a danger case never lets a call pass', async () => {
    for (const how of ['session-gone', 'restart-then-gone'] as const) {
      const req = h.danger();
      const caseId = await openCase(req);
      if (how === 'restart-then-gone') {
        h.restart();
        // The asker re-sends its request and joins the case again.
        await h.service.open(req, hookCaller(SESSION));
      }
      // The asker waits; the app sees the session go.
      const waiting = h.service.poll(
        caseId,
        { sessionId: SESSION, nonce: req.askerNonce, waitSeconds: 10 },
        new AbortController().signal,
      );
      h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
      expect(h.service.get(caseId)?.state).toBe('closed-elsewhere');
      // "closed" is no decision: the asker denies or parks. A later poll finds nothing either.
      expect(await waiting).toEqual({ status: 'closed' });
      expect(await poll(caseId, req.askerNonce)).not.toMatchObject({ status: 'answered' });
      // The same call again never gets a signed allow, a release or a delivery.
      const retry = h.danger({ command: 'git push --force origin main' });
      const again = await h.service.open(retry, hookCaller(SESSION));
      if (again.status === 'answered') expect(again.signed.body.outcome).not.toBe('allow');
      expect(h.events('release.used')).toHaveLength(0);
      expect(h.events('case.delivered')).toHaveLength(0);
    }
  });

  it('a seeded random sequence of 500 hook events never moves a danger case to closed-elsewhere', async () => {
    const rand = prng(21);
    let ms = h.now().getTime();
    const signals = createCaseSignals({
      cases: {
        signal: (s) => {
          h.service.signal(s);
        },
        confirmDelivery: (id, sha) => h.service.confirmDelivery(id, sha),
        openDerived: (r) => h.service.openDerived(r),
        closeDerived: (id, kind, reason) => {
          h.service.closeDerived(id, kind, reason);
        },
      },
      db: h.store.db,
      now: () => ms,
    });
    const req = h.danger();
    const caseId = await openCase(req);
    const hooks = [
      'UserPromptSubmit',
      'PostToolUse',
      'PermissionDenied',
      'Stop',
      'StopFailure',
      'SessionEnd',
      'SessionStart',
      'PreToolUse',
      'Notification',
      'MessageDisplay',
    ];
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const killers: CaseSignalKind[] = [
      'request-closed',
      'terminal-answer',
      'tool-finished',
      'next-turn',
      'turn-stopped',
      'idle-without-stop',
      'session-gone',
    ];
    let sawParked = false;
    for (let i = 0; i < 500; i++) {
      // The harness clock moves with `ms`, so a sweep crosses the hold deadline and the park.
      const step = Math.floor(rand() * 20);
      ms += step * 1000;
      h.advance(step);
      const choice = rand();
      if (choice < 0.55) {
        const hook = pick(hooks);
        const envelope: HookEnvelope = {
          v: 1,
          id: randomUUID(),
          at: new Date(ms).toISOString(),
          mode: 'hook',
          hook,
          sessionId: 'c-1',
          cwd: WORKTREE,
          fields: {
            tool_use_id: rand() < 0.5 ? (req.toolUseId ?? 'x') : `toolu_${nonce()}`,
            input_hash: rand() < 0.5 ? req.inputHash : 'f'.repeat(64),
            prompt_sha256: String(i).padStart(64, '0'),
            reason: '[Irreversible local deletion] blocked',
          },
        };
        signals.onEnvelope(envelope, {}, SESSION);
      } else if (choice < 0.85) {
        h.service.signal({
          origin: 'hook',
          sessionId: SESSION,
          kind: pick(killers),
          ...(rand() < 0.5 ? { toolUseId: req.toolUseId ?? '' } : {}),
          ...(rand() < 0.5 ? { inputHash: req.inputHash, cwd: WORKTREE } : {}),
        });
      } else if (choice < 0.93) {
        // The asker re-sends its request: a parked case may open again.
        await h.service.open(req, hookCaller(SESSION)).catch(() => undefined);
      } else {
        h.service.sweep();
      }
      const state = h.service.get(caseId)?.state;
      expect(state, `step ${String(i)}`).not.toBe('closed-elsewhere');
      if (state === 'parked') sawParked = true;
    }
    // The clock really crossed the hold deadline: the case was parked at some point.
    expect(sawParked).toBe(true);
    expect(
      h.events('case.closed').filter((e) => (e.payload as { caseId: string }).caseId === caseId),
    ).toHaveLength(0);
    // Only the app's own signal closes it.
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'session-gone' });
    expect(h.service.get(caseId)?.state).toBe('closed-elsewhere');
  });
});
