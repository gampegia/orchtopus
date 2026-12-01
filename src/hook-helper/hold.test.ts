import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenCaseRequest } from '../shared/api-types';
import { hashToolInput } from '../shared/hash';
import { endpointFrom } from './connection';
import { holdCase } from './hold';
import type { GetFn } from './transport';
import { makeRig, SESSION, type Rig } from './testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

const INPUT = { command: 'git push --force origin main' };

function request(): OpenCaseRequest {
  return {
    v: 1,
    kind: 'danger',
    sessionId: SESSION,
    via: 'helper',
    toolUseId: 'toolu_01DEMO00000000000001',
    tool: 'Bash',
    input: INPUT,
    inputHash: hashToolInput('Bash', INPUT),
    cwd: 'C:\\work\\acme-app',
    askerNonce: '0'.repeat(31) + 'a',
    commandFull: INPUT.command,
    commandRedacted: INPUT.command,
    description: null,
    ruleIds: ['demo-rule'],
    permissionSuggestions: [],
    questions: null,
    deadlineAt: new Date(rig.clock.startMs + 570_000).toISOString(),
    lookupOnly: false,
  };
}

function hold(get?: GetFn, deadlineElapsedMs = 570_000) {
  const endpoint = endpointFrom(rig.env);
  if (endpoint === null) throw new Error('no endpoint');
  const io = rig.io(['check'], '', get === undefined ? {} : { get });
  return holdCase(io, endpoint, request(), rig.clock.startMs + deadlineElapsedMs);
}

/** Paths of the app's requests in order, polls shortened to `poll`. */
function sequence(): string[] {
  return rig.app.requests.map((r) => (r.path.endsWith('/answer') ? 'poll' : r.path));
}

describe('holdCase', () => {
  it('each poll asks min(POLL_S, remaining) and allows the wait plus 5 s', async () => {
    const timeouts: number[] = [];
    const result = await hold((url, token, timeoutMs) => {
      if (url.includes('/answer')) timeouts.push(timeoutMs);
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toEqual({ kind: 'deadline' });
    expect(timeouts.slice(0, 2)).toEqual([25_000, 25_000]);
    expect(timeouts.at(-1)).toBe(15_000);
  });

  it('says hello before the open request and before every poll after the first', async () => {
    rig.app.answerWith('allow', {}, 70_000);
    await hold();
    // The first poll follows the open request within a second: the same hello covers it.
    expect(sequence()).toEqual([
      '/v1/hello',
      '/v1/cases',
      'poll',
      '/v1/hello',
      'poll',
      '/v1/hello',
      'poll',
      '/v1/hello',
      'poll',
    ]);
  });

  it('the fast path runs one hello; a poll 20 s later runs a new one', async () => {
    rig.app.answerWith('allow', {}, 0);
    expect(await hold()).toMatchObject({ kind: 'answer' });
    expect(rig.app.requestsTo('/v1/hello').map((r) => r.at)).toEqual([0]);
  });

  it('a hello under 1 s old is reused; an older one is not', async () => {
    rig.app.answerWith('allow', {}, 30_000);
    await hold();
    expect(rig.app.requestsTo('/v1/hello').map((r) => r.at)).toEqual([0, 20_000]);
  });

  it('after a failed request the next request always runs a fresh hello', async () => {
    rig.app.notReadyUntilMs = 500;
    rig.app.answerWith('allow', {}, 0);
    await hold();
    // 503 at 0 s; the retry after one second says hello again before the open request.
    expect(sequence().slice(0, 4)).toEqual(['/v1/hello', '/v1/cases', '/v1/hello', '/v1/cases']);
  });

  it('the last poll never runs past the deadline plus 5 s, even after a slow hello', async () => {
    const polls: { at: number; timeoutMs: number; waitMs: number }[] = [];
    const result = await hold((url, token, timeoutMs) => {
      if (url.includes('/v1/hello')) rig.clock.advance(1_500);
      if (url.includes('/answer')) {
        const wait = Number(new URL(url).searchParams.get('waitSeconds')) * 1000;
        polls.push({ at: rig.clock.elapsedMs(), timeoutMs, waitMs: wait });
      }
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toEqual({ kind: 'deadline' });
    for (const poll of polls) {
      expect(poll.waitMs).toBeLessThanOrEqual(570_000 - poll.at);
      expect(poll.timeoutMs).toBeLessThanOrEqual(570_000 - poll.at + 5_000);
    }
    expect(polls.at(-1)?.timeoutMs).toBeLessThan(25_000);
  });

  it('a verified allow returns the answer body', async () => {
    rig.app.answerWith('allow', {}, 30_000);
    const result = await hold();
    expect(result).toMatchObject({ kind: 'answer', body: { outcome: 'allow', caseId: 'case-1' } });
  });

  it('a network error mid-hold sleeps, says hello and re-sends the same request', async () => {
    let failed = false;
    const result = await hold((url, token, timeoutMs) => {
      if (!failed && url.includes('/answer') && rig.clock.elapsedMs() >= 40_000) {
        failed = true;
        return Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
      }
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toEqual({ kind: 'deadline' });
    const opens = rig.app.requestsTo('/v1/cases');
    expect(opens).toHaveLength(2);
    expect(opens[1]?.at).toBe(41_000);
    expect(opens[1]?.body).toEqual(opens[0]?.body);
    const hellos = rig.app.requestsTo('/v1/hello').map((r) => r.at);
    expect(hellos.slice(0, 3)).toEqual([0, 20_000, 40_000]);
    // After the failed poll: one second of sleep, a fresh hello, the same open request, poll.
    expect(hellos.slice(3, 5)).toEqual([41_000, 61_000]);
  });

  it('the app going down mid-hold keeps polling until the deadline', async () => {
    rig.app.answerWith('allow', {}, 300_000);
    const result = await hold((url, token, timeoutMs) => {
      rig.app.down = rig.clock.elapsedMs() >= 60_000 && rig.clock.elapsedMs() < 200_000;
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toMatchObject({ kind: 'answer' });
    expect(rig.clock.elapsedMs()).toBe(300_000);
  });

  it('a 404 for the case re-sends the open request', async () => {
    rig.app.answerWith('allow', {}, 100_000);
    const result = await hold((url, token, timeoutMs) => {
      if (url.includes('/answer') && rig.clock.elapsedMs() === 20_000) rig.app.cases.clear();
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toMatchObject({ kind: 'answer', body: { caseId: 'case-2' } });
  });

  it('a pending answer that comes at once never makes the helper spin', async () => {
    let polls = 0;
    const result = await hold((url, token, timeoutMs) => {
      if (!url.includes('/answer')) return rig.app.get(url, token, timeoutMs);
      polls += 1;
      return Promise.resolve({ status: 200, body: '{"status":"pending"}' });
    }, 30_000);
    expect(result).toEqual({ kind: 'deadline' });
    expect(polls).toBe(30);
    expect(rig.app.requestsTo('/v1/cases')).toHaveLength(1);
  });

  it('a 401 after the case is open is retried with the token file read again', async () => {
    const renewed = randomBytes(32).toString('hex');
    rig.app.answerWith('allow', {}, 100_000);
    const result = await hold((url, token, timeoutMs) => {
      const at = rig.clock.elapsedMs();
      // The app takes a new token at 40 s; its file is written only at 45 s.
      if (at >= 40_000 && rig.app.token !== renewed) rig.app.token = renewed;
      if (at >= 45_000) rig.app.writeToken(renewed);
      return rig.app.get(url, token, timeoutMs);
    });
    expect(result).toMatchObject({ kind: 'answer', body: { outcome: 'allow' } });
    const refused = rig.app.requests.filter((r) => r.token !== null && r.token !== renewed);
    expect(refused.some((r) => r.at >= 40_000)).toBe(true);
    expect(rig.app.requestsTo('/v1/cases').filter((r) => r.token === renewed)).not.toEqual([]);
  });

  it('a 401 before any case is open means the app is not usable: unreachable at once', async () => {
    rig.app.token = randomBytes(32).toString('hex');
    expect(await hold()).toEqual({ kind: 'unreachable' });
    expect(rig.clock.elapsedMs()).toBe(0);
    expect(rig.app.requestsTo('/v1/cases')).toHaveLength(1);
  });

  it.each([409, 403, 422])('a %i on the poll ends the hold as refused', async (status) => {
    const result = await hold((url, token, timeoutMs) =>
      url.includes('/answer')
        ? Promise.resolve({ status, body: '{}' })
        : rig.app.get(url, token, timeoutMs),
    );
    expect(result).toEqual({ kind: 'refused', status });
  });

  it('the app unreachable before any case is open returns unreachable at once', async () => {
    rig.app.down = true;
    expect(await hold()).toEqual({ kind: 'unreachable' });
    expect(rig.clock.elapsedMs()).toBe(0);
  });

  it('a 409 on open ends the hold as refused', async () => {
    rig.app.onOpen = () => ({ status: 409, body: '{}' });
    expect(await hold()).toEqual({ kind: 'refused', status: 409 });
  });
});
