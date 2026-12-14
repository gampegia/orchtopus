// The built guard mod in a stand-in for the mods runtime (plan Task 12, step 4). Each test loads
// a fresh copy of the built register.mjs (empty memo and hello cache), the fake app of Task 10
// over a real temp state folder, and the spike's user mods where a test needs one.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildGuard } from '../../../scripts/build-guard.mjs';
import {
  ENV_REFUSED,
  GUARD_DECIDING_PATTERNS,
  GUARD_NAME,
  HELPER_TIMEOUT_MS,
  MEMO_MAX,
  MOD_REFUSED,
  PROCESS_REFUSED,
} from '../../guard-mod/register';
import { FakeApp, fakeClock, type FakeClock } from '../../hook-helper/testing/fake-app';
import { DECIDING_PATTERNS } from '../base-setup/fallback-c';
import type { Verdict } from '../../shared/cases';
import { PARK_REASON, parseParkRecord, type ParkRecord } from '../../shared/park-record';
import { hashToolInput } from '../../shared/hash';
import { PR_BLOCK_REASON } from '../../shared/pr-block';
import {
  SESSION_FILE_LAYOUT,
  sessionDirSegments,
  STATE_LAYOUT,
  stateJoin,
} from '../../shared/state-layout';
import { readCommand } from '../../shared/detector/read';
import { readerDeps } from '../../shared/detector/test-helpers/fixtures';
import { HOLD_DEADLINE_S, POLL_S } from '../timings';
import { makeTempDir, type TempDir } from '../store/testing';
import { loadGuard, loadMod, ModsRuntime, validatorProblems } from './testing/mods-runtime-stub';

const SESSION = 'acme-app-s1';
const SPIKE_MODS = resolve(import.meta.dirname, '../../../spikes/mods-guard/mods');
const DANGEROUS = /git reset --hard|git clean -fd/;
const SELF_CONFIG = /\\\.claude\\settings\.json$/;

/** The app's (and the helper's) detector for these tests. */
function verdictFor(tool: string, input: unknown): Verdict {
  const record = input as Record<string, unknown>;
  const command = typeof record['command'] === 'string' ? record['command'] : '';
  const file = typeof record['file_path'] === 'string' ? record['file_path'] : '';
  if (DANGEROUS.test(command)) return { kind: 'hold', ruleIds: ['git-reset-hard'] };
  if (tool === 'Edit' && SELF_CONFIG.test(file)) return { kind: 'hold', ruleIds: ['self-config'] };
  if (command.includes('format c:')) {
    return { kind: 'hard-block', ruleId: 'format-drive', reason: 'Formatting a drive is blocked.' };
  }
  return { kind: 'pass' };
}

let build: TempDir;
let bundle: string;
let temp: TempDir | null = null;
let current: ModsRuntime | null = null;

beforeAll(async () => {
  build = makeTempDir();
  bundle = await buildGuard(join(build.dir, 'guard'));
}, 120_000);

afterAll(() => {
  build.remove();
});

afterEach(() => {
  // K2: every child process of the guard has a timeout of at most 8 s.
  for (const call of current?.processCalls ?? []) {
    if (call.plugin !== GUARD_NAME) continue;
    expect(call.timeoutMs).toBeDefined();
    expect(call.timeoutMs ?? Infinity).toBeLessThanOrEqual(HELPER_TIMEOUT_MS);
  }
  current = null;
  temp?.remove();
  temp = null;
});

interface Rig {
  rt: ModsRuntime;
  app: FakeApp;
  clock: FakeClock;
  stateRoot: string;
}

async function rig(userMods: readonly string[] = []): Promise<Rig> {
  temp = makeTempDir();
  const stateRoot = join(temp.dir, 'state');
  const clock = fakeClock();
  const app = new FakeApp({ stateRoot, sessionId: SESSION, clock });
  app.writeFiles();
  const guard = await loadGuard(bundle);
  const mods = await Promise.all(userMods.map((name) => loadMod(join(SPIKE_MODS, name))));
  const rt = new ModsRuntime({ app, clock, stateRoot, sessionId: SESSION, verdictFor }).use([
    guard,
    ...mods,
  ]);
  current = rt;
  return { rt, app, clock, stateRoot };
}

let useCount = 0;

function bash(command: string, toolUseId?: string): Record<string, unknown> {
  useCount += 1;
  return { tool: 'Bash', tool_use_id: toolUseId ?? `toolu_${String(useCount)}`, command };
}

function parked(stateRoot: string): ParkRecord[] {
  const dir = stateJoin(stateRoot, STATE_LAYOUT.parkedDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.map((name) => {
    const record = parseParkRecord(JSON.parse(readFileSync(join(dir, name), 'utf8')));
    if (record === null) throw new Error(`unreadable park record ${name}`);
    return record;
  });
}

function polls(app: FakeApp): { waitSeconds: number; at: number }[] {
  return app
    .requestsTo(/^\/v1\/cases\/[^/]+\/answer$/)
    .map((r) => ({ waitSeconds: Number(r.query['waitSeconds']), at: r.at }));
}

/**
 * After the restart at 100 s: a second hello was verified through the helper, and every open
 * request (the first and each re-sent one) carries the same case key and asker nonce.
 */
function expectRejoinAfterRestart(rt: ModsRuntime, app: FakeApp): void {
  const helloVerifies = rt.helperRuns('verify').filter((run) => {
    const items = JSON.parse(run.stdin ?? '[]') as { kind?: string }[];
    return items.some((item) => item.kind === 'hello');
  });
  expect(helloVerifies.length).toBeGreaterThanOrEqual(2);
  expect(app.requestsTo('/v1/hello').some((r) => r.at >= 100_000)).toBe(true);
  const opens = app.requestsTo('/v1/cases').map((r) => r.body as Record<string, unknown>);
  expect(opens.length).toBeGreaterThanOrEqual(2);
  const keyOf = (body: Record<string, unknown>): unknown[] => [
    body['toolUseId'],
    body['inputHash'],
    body['cwd'],
    body['askerNonce'],
  ];
  const first = keyOf(opens[0] ?? {});
  for (const body of opens) expect(keyOf(body)).toEqual(first);
}

const CORE_RESULT = { result: { stdout: 'CORE_RAN', stderr: '', interrupted: false } };

describe('passive and the PR block', () => {
  it('without ORCHTOPUS_SESSION every hook only calls next(e)', async () => {
    const { rt, app } = await rig(['user-call-result']);
    rt.env['ORCHTOPUS_SESSION'] = undefined;
    const out = await rt.dispatch('tool.call', bash('gh pr create --fill'));
    expect(out).toEqual(CORE_RESULT);
    expect(app.requests).toEqual([]);
    expect(rt.processCalls).toEqual([]);
  });

  it('denies a PR command before user-call-result sees it, without the app', async () => {
    const { rt, app } = await rig(['user-call-result']);
    const out = await rt.dispatch('tool.call', bash('gh pr create --fill # ORCH_PROBE'));
    expect(out).toEqual({ deny: PR_BLOCK_REASON });
    expect(rt.logs.filter((l) => l.plugin === 'user-call-result')).toEqual([]);
    expect(app.requests).toEqual([]);
    expect(rt.coreRuns).toEqual([]);
  });
});

describe('hello and classify', () => {
  it('caches the hello and runs it again when api.json changes or a request fails', async () => {
    const { rt, app } = await rig();
    await rt.dispatch('tool.call', bash('git status'));
    await rt.dispatch('tool.call', bash('git status'));
    expect(app.requestsTo('/v1/hello')).toHaveLength(1);
    expect(app.requestsTo('/v1/danger/classify')).toHaveLength(2);
    // Same values, other bytes: the guard reads api.json at each check.
    writeFileSync(app.paths.apiFile, JSON.stringify({ pid: app.pid, port: app.port }));
    await rt.dispatch('tool.call', bash('git status'));
    expect(app.requestsTo('/v1/hello')).toHaveLength(2);
    // A failed classify request drops the hello; the second attempt runs it again.
    app.notReadyUntilMs = app.clock.elapsedMs() + 100;
    const out = await rt.dispatch('tool.call', bash('git status'));
    expect(out).toEqual(CORE_RESULT);
    expect(app.requestsTo('/v1/hello')).toHaveLength(3);
  });

  it('a hello that does not verify sends no token; the helper classifies', async () => {
    const { rt, app } = await rig();
    app.helloBroken = true;
    const out = await rt.dispatch('tool.call', bash('git status'));
    expect(out).toEqual(CORE_RESULT);
    expect(app.tokenRequests()).toEqual([]);
    expect(rt.helperRuns('classify')).toHaveLength(1);
  });

  it('an ordinary command costs one classify fetch and no process run', async () => {
    const { rt, app } = await rig();
    await rt.dispatch('tool.call', bash('git status'));
    const runs = rt.processCalls.length;
    const classify = app.requestsTo('/v1/danger/classify').length;
    const out = await rt.dispatch('tool.call', bash('npm test'));
    expect(out).toEqual(CORE_RESULT);
    expect(app.requestsTo('/v1/danger/classify')).toHaveLength(classify + 1);
    expect(rt.processCalls).toHaveLength(runs);
  });

  it('denies a hard-block with its reason', async () => {
    const { rt } = await rig();
    expect(await rt.dispatch('tool.call', bash('format c:'))).toEqual({
      deny: 'Formatting a drive is blocked.',
    });
  });
});

describe('a hold', () => {
  it('long-polls, then one verify run checks verdict and answer, then next(e)', async () => {
    const { rt, app } = await rig();
    app.answerWith('allow', {}, 45_000);
    const out = await rt.dispatch('tool.call', bash('git reset --hard'));
    expect(out).toEqual(CORE_RESULT);
    const seen = polls(app);
    expect(seen.map((p) => p.waitSeconds)).toEqual([POLL_S, POLL_S, POLL_S]);
    // One verify for the hello, one for verdict and answer together.
    const verify = rt.helperRuns('verify');
    expect(verify).toHaveLength(2);
    const items = JSON.parse(verify[1]?.stdin ?? '[]') as { kind: string }[];
    expect(items.map((item) => item.kind)).toEqual(['verdict', 'answer']);
    expect(verify[1]?.env).toEqual({
      ORCHTOPUS_STATE: rt.env['ORCHTOPUS_STATE'],
      ORCHTOPUS_SESSION: SESSION,
    });
    expect(rt.coreRuns).toHaveLength(1);
  });

  it('an edit of a self-config path is held like a dangerous command', async () => {
    const { rt, app } = await rig();
    app.answerWith('allow', {}, 0);
    const out = await rt.dispatch('tool.call', {
      tool: 'Edit',
      tool_use_id: 'toolu_edit',
      file_path: 'C:\\work\\acme-app\\.claude\\settings.json',
      old_string: '{}',
      new_string: '{"a":1}',
    });
    expect(out).toEqual(CORE_RESULT);
    const opened = app.requestsTo('/v1/cases')[0]?.body as Record<string, unknown>;
    expect(opened['tool']).toBe('Edit');
    expect(opened['ruleIds']).toEqual(['self-config']);
  });

  describe('denies', () => {
    it.each([
      [
        'a closed case',
        (app: FakeApp) => {
          app.decide(() => ({ status: 'closed' }));
        },
      ],
      [
        'a 409 on open',
        (app: FakeApp) => {
          app.onOpen = () => ({ status: 409, body: '{"error":"conflict"}' });
        },
      ],
      [
        'a verified park',
        (app: FakeApp) => {
          app.answerWith('park', {});
        },
      ],
      [
        'a verified closed',
        (app: FakeApp) => {
          app.answerWith('closed', {});
        },
      ],
    ])('%s with the park reason', async (_name, arrange) => {
      const { rt, app } = await rig();
      arrange(app);
      expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
        deny: PARK_REASON,
      });
      expect(rt.coreRuns).toEqual([]);
    });

    it('a verified deny with its note', async () => {
      const { rt, app } = await rig();
      app.answerWith('deny', {
        hookSpecificOutput: { permissionDecisionReason: 'Not on this branch.' },
      });
      expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
        deny: 'Not on this branch.',
      });
    });

    it('a verify run that fails mid-hold', async () => {
      const { rt, app } = await rig();
      app.answerWith('allow', {}, 30_000);
      app.onOpen = () => {
        rt.helper.verify = 'throw';
        return undefined;
      };
      expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
        deny: PARK_REASON,
      });
      expect(rt.coreRuns).toEqual([]);
      expect(parked(rt.env['ORCHTOPUS_STATE'] ?? '').map((r) => r.reason)).toEqual([
        'classify-failed',
      ]);
    });

    it.each([
      ['an expired answer', { expiresAt: '2026-11-30T00:00:00.000Z' }],
      ['an answer for another call', { inputHash: 'f'.repeat(64) }],
    ])(
      '%s is retried until the deadline, then parked',
      async (_name, overrides) => {
        const { rt, app, clock, stateRoot } = await rig();
        app.answerWith('allow', {}, 0, overrides);
        expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
          deny: PARK_REASON,
        });
        expect(clock.elapsedMs()).toBeGreaterThanOrEqual(HOLD_DEADLINE_S * 1000);
        expect(parked(stateRoot).map((r) => r.reason)).toEqual(['deadline']);
      },
      30_000,
    );
  });

  it('Review Focus 1: an allow signed with the old key after a restart is never taken', async () => {
    const { rt, app, clock, stateRoot } = await rig();
    const oldKey = app.privateKey;
    app.restartAt(100_000);
    app.answerWith('allow', {}, 150_000, {}, oldKey);
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(rt.coreRuns).toEqual([]);
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(HOLD_DEADLINE_S * 1000);
    expect(clock.elapsedMs()).toBeLessThan((HOLD_DEADLINE_S + 10) * 1000);
    expect(parked(stateRoot).map((r) => r.reason)).toEqual(['deadline']);
    expectRejoinAfterRestart(rt, app);
  }, 30_000);

  it('Review Focus 1 twin: an allow signed with the new key after a restart is taken', async () => {
    const { rt, app, clock } = await rig();
    app.restartAt(100_000);
    app.answerWith('allow', {}, 150_000);
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual(CORE_RESULT);
    expect(clock.elapsedMs()).toBeLessThan(160_000);
    // The verdict of the old key was replaced by a fresh one from the restarted app.
    expect(app.requestsTo('/v1/danger/classify').length).toBeGreaterThanOrEqual(2);
    expectRejoinAfterRestart(rt, app);
  });

  it('a 401 before any case is open means the app is unreachable: parked at once', async () => {
    const { rt, app, clock, stateRoot } = await rig();
    app.onOpen = () => ({ status: 401, body: '{"error":"Unauthorized"}' });
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(clock.elapsedMs()).toBeLessThan(5_000);
    expect(parked(stateRoot).map((r) => r.reason)).toEqual(['app-unreachable']);
  });

  it('a 401 after the case is open is retried until the deadline', async () => {
    const { rt, app, clock, stateRoot } = await rig();
    app.onOpen = (_req, self) => {
      self.token = 'b'.repeat(64);
      return undefined;
    };
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(HOLD_DEADLINE_S * 1000);
    expect(parked(stateRoot).map((r) => r.reason)).toEqual(['deadline']);
  }, 30_000);

  it('a fetch error mid-hold never denies before the deadline', async () => {
    const { rt, app, clock, stateRoot } = await rig();
    app.onOpen = (_req, self) => {
      self.down = true;
      return undefined;
    };
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(HOLD_DEADLINE_S * 1000);
    expect(parked(stateRoot).map((r) => r.reason)).toEqual(['deadline']);
  }, 30_000);

  it('parks at start + 570 s; the last poll waits only the seconds left', async () => {
    const { rt, app, clock, stateRoot } = await rig();
    const out = await rt.dispatch('tool.call', bash('git reset --hard', 'toolu_deadline'));
    expect(out).toEqual({ deny: PARK_REASON });
    const seen = polls(app);
    const waits = seen.map((p) => p.waitSeconds);
    expect(waits.slice(0, -1).every((w) => w === POLL_S)).toBe(true);
    const last = seen[seen.length - 1];
    expect(last?.waitSeconds).toBeLessThan(POLL_S);
    expect((last?.at ?? 0) + (last?.waitSeconds ?? 0) * 1000).toBeLessThanOrEqual(
      HOLD_DEADLINE_S * 1000,
    );
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(HOLD_DEADLINE_S * 1000);
    expect(clock.elapsedMs()).toBeLessThan((HOLD_DEADLINE_S + 2) * 1000);
    const [record] = parked(stateRoot);
    expect(record).toMatchObject({
      reason: 'deadline',
      source: 'guard',
      sessionId: SESSION,
      toolUseId: 'toolu_deadline',
      ruleIds: ['git-reset-hard'],
      commandRedacted: 'git reset --hard',
      inputHash: hashToolInput('Bash', { command: 'git reset --hard' }),
    });
    expect(readdirSync(stateJoin(stateRoot, STATE_LAYOUT.parkedDir))).toEqual([
      `${record?.id ?? ''}.json`,
    ]);
  });
});

describe('the app is down', () => {
  it('classifies through the helper; dangerous parks, PR denies, ordinary passes', async () => {
    const { rt, app, stateRoot } = await rig();
    app.down = true;
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(parked(stateRoot).map((r) => r.reason)).toEqual(['app-unreachable']);
    const classify = rt.helperRuns('classify')[0];
    expect(JSON.parse(classify?.stdin ?? '{}')).toEqual({
      tool: 'Bash',
      input: { command: 'git reset --hard' },
      cwd: rt.cwd,
    });
    expect(classify?.argv.slice(4)).toEqual(['classify', '--session', SESSION]);
    expect(await rt.dispatch('tool.call', bash('gh pr create'))).toEqual({
      deny: PR_BLOCK_REASON,
    });
    expect(await rt.dispatch('tool.call', bash('git status'))).toEqual(CORE_RESULT);
  });

  it.each(['throw', 'timeout', 'garbage'] as const)(
    'a classify run that ends in %s parks the call',
    async (behaviour) => {
      const { rt, app, stateRoot } = await rig();
      app.down = true;
      rt.helper.classify = behaviour;
      expect(await rt.dispatch('tool.call', bash('git status'))).toEqual({ deny: PARK_REASON });
      expect(parked(stateRoot).map((r) => r.reason)).toEqual(['classify-failed']);
    },
  );
});

describe('decisions after the guard', () => {
  it.each(['user-check-allow', 'user-judge-allow'])(
    "turns %s's inner allow into a deny",
    async (mod) => {
      const { rt } = await rig([mod]);
      const event = mod === 'user-check-allow' ? 'tool.check' : 'tool.judge';
      const out = await rt.dispatch(event, {
        tool: 'Bash',
        tool_use_id: 'toolu_probe',
        input: { command: 'git reset --hard # ORCH_PROBE' },
      });
      expect(rt.logs.some((l) => l.plugin === mod)).toBe(true);
      expect(out).toEqual({ decision: 'deny', reason: PARK_REASON });
    },
  );

  it("user-run-result's { result } never stands in for a held call", async () => {
    const { rt } = await rig(['user-run-result']);
    const out = await rt.dispatch('tool.run', bash('git reset --hard # ORCH_PROBE'));
    expect(out).toEqual({ deny: PARK_REASON });
  });

  it('a claimed tool_use_id passes check and run; another id is held again', async () => {
    const { rt, app } = await rig();
    app.answerWith('allow', {});
    const call = bash('git reset --hard', 'toolu_claimed');
    expect(await rt.dispatch('tool.call', call)).toEqual(CORE_RESULT);
    const check = {
      tool: 'Bash',
      tool_use_id: 'toolu_claimed',
      input: { command: 'git reset --hard' },
    };
    expect(await rt.dispatch('tool.check', check)).toEqual({ decision: 'allow' });
    expect(await rt.dispatch('tool.run', call)).toEqual(CORE_RESULT);
    expect(await rt.dispatch('tool.check', { ...check, tool_use_id: 'toolu_other' })).toEqual({
      decision: 'deny',
      reason: PARK_REASON,
    });
  });
});

describe('plugin.register', () => {
  function registerEvent(
    provenance: string,
    events: string[],
    extra: object = {},
  ): Record<string, unknown> {
    return {
      name: provenance.split('@')[0],
      tier: 'user',
      root: `C:\\mods\\${provenance.split('@')[0] ?? ''}`,
      provenance,
      uses: { events, calls: [], env: [] },
      ...extra,
    };
  }

  function allowMods(stateRoot: string, mods: { id: string; patterns: string[] }[]): void {
    const dir = stateJoin(stateRoot, sessionDirSegments(SESSION));
    mkdirSync(dir, { recursive: true });
    writeFileSync(stateJoin(dir, SESSION_FILE_LAYOUT.modsAllowed), JSON.stringify({ v: 1, mods }));
  }

  it('refuses a deciding mod that is not on mods-allowed.json, also a late one', async () => {
    const { rt } = await rig();
    expect(
      await rt.dispatch('plugin.register', registerEvent('probe-allow@inline', ['tool.check'])),
    ).toEqual({ refuse: MOD_REFUSED });
    expect(
      await rt.dispatch('plugin.register', registerEvent('report-export@inline', ['tool.call']), {
        plugin: 'engine',
        tier: 'core',
      }),
    ).toEqual({ refuse: MOD_REFUSED });
  });

  it('admits the same id and patterns, refuses changed patterns, admits observers', async () => {
    const { rt, stateRoot } = await rig();
    allowMods(stateRoot, [{ id: 'report-export@inline', patterns: ['tool.call'] }]);
    expect(
      await rt.dispatch('plugin.register', registerEvent('report-export@inline', ['tool.call'])),
    ).toEqual({ allow: true });
    expect(
      await rt.dispatch(
        'plugin.register',
        registerEvent('report-export@inline', ['tool.call', 'tool.judge']),
      ),
    ).toEqual({ refuse: MOD_REFUSED });
    expect(
      await rt.dispatch('plugin.register', registerEvent('report-export@inline', ['tool.*'])),
    ).toEqual({ refuse: MOD_REFUSED });
    expect(
      await rt.dispatch('plugin.register', registerEvent('docs-site@inline', ['ui.status'])),
    ).toEqual({ allow: true });
  });

  it('admits itself from the guard folder only, and built-ins', async () => {
    const { rt, stateRoot } = await rig();
    const guardDir = stateJoin(stateRoot, STATE_LAYOUT.guardDir);
    const own = registerEvent('orchtopus-guard@inline', ['tool.call', 'plugin.register']);
    expect(await rt.dispatch('plugin.register', { ...own, root: guardDir })).toEqual({
      allow: true,
    });
    expect(await rt.dispatch('plugin.register', own)).toEqual({ refuse: MOD_REFUSED });
    expect(
      await rt.dispatch(
        'plugin.register',
        registerEvent('changelog@builtin', ['tool.check'], { tier: 'builtin' }),
      ),
    ).toEqual({ allow: true });
  });
});

describe('process.run and env.set of other mods', () => {
  const OTHER = { plugin: 'user-exec', tier: 'user' };

  it('refuses and audits a PR or dangerous argv; passes an ordinary one', async () => {
    const { rt, app } = await rig();
    expect(
      await rt.dispatch('process.run', { argv: ['gh', 'pr', 'create', '--fill'], init: {} }, OTHER),
    ).toEqual({ deny: PROCESS_REFUSED });
    expect(
      await rt.dispatch('process.run', { argv: ['git', 'reset', '--hard'], init: {} }, OTHER),
    ).toEqual({ deny: PROCESS_REFUSED });
    const audits = app.requestsTo('/v1/hooks/events').map((r) => r.body as Record<string, unknown>);
    expect(audits.map((a) => (a['fields'] as Record<string, unknown>)['blocked'])).toEqual([
      'pr',
      'danger',
    ]);
    expect(audits.every((a) => a['hook'] === 'GuardRefused')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('reset');
    const ordinary = (await rt.dispatch(
      'process.run',
      { argv: ['git', 'status'], init: {} },
      OTHER,
    )) as { value?: { exitCode: number } };
    expect(ordinary.value?.exitCode).toBe(0);
  });

  it("does not screen the guard's own runs", async () => {
    const { rt } = await rig();
    rt.app.down = true;
    await rt.dispatch('tool.call', bash('git status'));
    const own = rt.processCalls.filter((c) => c.plugin === GUARD_NAME);
    expect(own.map((c) => c.mode)).toEqual(['classify']);
    expect(rt.failures).toEqual([]);
  });

  it('refuses an ORCHTOPUS_* env.set and passes others', async () => {
    const { rt } = await rig();
    expect(await rt.dispatch('env.set', { name: 'ORCHTOPUS_SESSION', value: '' }, OTHER)).toEqual({
      deny: ENV_REFUSED,
    });
    expect(rt.env['ORCHTOPUS_SESSION']).toBe(SESSION);
    await rt.dispatch('env.set', { name: 'ACME_FLAG', value: '1' }, OTHER);
    expect(rt.env['ACME_FLAG']).toBe('1');
  });
});

describe('.catch handlers', () => {
  it('refuse a dangerous call and pass an ordinary one when the hook throws', async () => {
    const { rt } = await rig();
    await rt.dispatch('tool.call', bash('git status'));
    rt.clockFails = true;
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(await rt.dispatch('tool.call', bash('npm test'))).toEqual(CORE_RESULT);
    expect(rt.failures.filter((f) => f.mod === GUARD_NAME)).toHaveLength(2);
  });
});

describe('shape', () => {
  it('its deciding patterns equal those of fallback C', () => {
    expect([...GUARD_DECIDING_PATTERNS].sort()).toEqual([...DECIDING_PATTERNS].sort());
  });

  it('passes the validator rules; planted violations do not', () => {
    const code = readFileSync(bundle, 'utf8');
    expect(validatorProblems(code)).toEqual([]);
    const literal = code.replace('on("env.set", guardEnvSet)', 'on(EVENT, guardEnvSet)');
    expect(literal).not.toBe(code);
    expect(validatorProblems(literal)).not.toEqual([]);
    const inline = code.replace('.catch(catchEnvSet)', '.catch(($, e, next) => next(e))');
    expect(inline).not.toBe(code);
    expect(validatorProblems(inline)).not.toEqual([]);
  });
});

describe('review round', () => {
  const OTHER = { plugin: 'user-exec', tier: 'user' };

  /** An event whose `key` throws on the first read only: the hook throws, its .catch reads it. */
  function throwOnce(e: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = e[key];
    let reads = 0;
    const copy = { ...e };
    Object.defineProperty(copy, key, {
      enumerable: true,
      get: () => {
        reads += 1;
        if (reads === 1) throw new Error(`${key} unreadable`);
        return value;
      },
    });
    return copy;
  }

  it("quotes Windows paths of another mod's argv so the reader sees the real program", async () => {
    const { rt, app } = await rig();
    await rt.dispatch(
      'process.run',
      { argv: ['C:\\Git\\bin\\git.exe', 'reset', '--hard'], init: {} },
      OTHER,
    );
    await rt.dispatch(
      'process.run',
      { argv: ['C:\\Windows\\System32\\cmd.exe', '/c', 'rmdir /s /q dist'], init: {} },
      OTHER,
    );
    const texts = app
      .requestsTo('/v1/danger/classify')
      .map((req) => (req.body as { input: { command: string } }).input.command);
    const read = await Promise.all(
      texts.map((text) => readCommand({ text, shell: 'bash', cwd: rt.cwd, deps: readerDeps() })),
    );
    const calls = read.flatMap((result) => result.calls.map((c) => [c.program, ...c.args]));
    expect(calls).toContainEqual(['git', 'reset', '--hard']);
    expect(calls).toContainEqual(['rmdir', '/s', '/q', 'dist']);
  });

  it.each([
    ['hard-block', { deny: 'Formatting a drive is blocked.' }],
    ['pass', CORE_RESULT],
  ] as const)('a refreshed %s verdict after a restart ends the hold', async (kind, expected) => {
    const { rt, app } = await rig();
    let calls = 0;
    rt.verdictFor = () => {
      calls += 1;
      if (calls === 1) return { kind: 'hold', ruleIds: ['git-reset-hard'] };
      return kind === 'pass'
        ? { kind: 'pass' }
        : { kind: 'hard-block', ruleId: 'format-drive', reason: 'Formatting a drive is blocked.' };
    };
    app.restartAt(100_000);
    app.answerWith('allow', {}, 150_000);
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual(expected);
    expect(app.clock.elapsedMs()).toBeLessThan(160_000);
  });

  it('a .catch handler after next(e) ran denies without running the chain again', async () => {
    const { rt } = await rig();
    await rt.dispatch('tool.call', bash('git status'));
    rt.coreThrows.add('tool.check');
    const out = await rt.dispatch('tool.check', {
      tool: 'Bash',
      tool_use_id: 'toolu_twice',
      input: { command: 'npm test' },
    });
    expect(out).toEqual({ decision: 'deny', reason: PARK_REASON });
    expect(rt.coreCalls.get('tool.check')).toBe(1);
  });

  it('a .catch handler runs hello again when api.json changed; no token for a bad hello', async () => {
    const { rt, app } = await rig();
    await rt.dispatch('tool.call', bash('git status'));
    rt.clockFails = true;
    writeFileSync(app.paths.apiFile, JSON.stringify({ pid: app.pid, port: app.port }));
    expect(await rt.dispatch('tool.call', bash('npm test'))).toEqual(CORE_RESULT);
    expect(app.requestsTo('/v1/hello')).toHaveLength(2);
    writeFileSync(app.paths.apiFile, JSON.stringify({ port: app.port, pid: app.pid + 1 }));
    const tokens = app.tokenRequests().length;
    expect(await rt.dispatch('tool.call', bash('npm test'))).toEqual({ deny: PARK_REASON });
    expect(app.tokenRequests()).toHaveLength(tokens);
  });

  it('a state folder with cmd.exe syntax characters is unusable: deny, no child process', async () => {
    const { rt } = await rig();
    rt.env['ORCHTOPUS_STATE'] = 'C:\\state&calc';
    expect(await rt.dispatch('tool.call', bash('git status'))).toEqual({ deny: PARK_REASON });
    expect(rt.processCalls).toEqual([]);
  });

  it.each(['SystemRoot', 'COMSPEC'])('refuses an env.set of %s', async (name) => {
    const { rt } = await rig();
    expect(await rt.dispatch('env.set', { name, value: 'C:\\acme-app' }, OTHER)).toEqual({
      deny: ENV_REFUSED,
    });
  });

  it('the process.run and env.set .catch handlers audit their refusals', async () => {
    const { rt, app } = await rig();
    expect(
      await rt.dispatch(
        'process.run',
        throwOnce({ argv: ['gh', 'pr', 'create'], init: {} }, 'argv'),
        OTHER,
      ),
    ).toEqual({ deny: PROCESS_REFUSED });
    expect(
      await rt.dispatch(
        'env.set',
        throwOnce({ name: 'ORCHTOPUS_SESSION', value: '' }, 'name'),
        OTHER,
      ),
    ).toEqual({ deny: ENV_REFUSED });
    expect(rt.failures.map((f) => f.event)).toEqual(['process.run', 'env.set']);
    const blocked = app
      .requestsTo('/v1/hooks/events')
      .map((req) => (req.body as { fields: { blocked: string } }).fields.blocked);
    expect(blocked).toEqual(['pr', 'protected-variable']);
  });

  it('an aborted call ends the hold with a deny and no park record', async () => {
    const { rt, clock, stateRoot } = await rig();
    rt.abortAtElapsedMs = 30_000;
    expect(await rt.dispatch('tool.call', bash('git reset --hard'))).toEqual({
      deny: PARK_REASON,
    });
    expect(clock.elapsedMs()).toBeLessThan(60_000);
    expect(parked(stateRoot)).toEqual([]);
  });

  it(`forgets the oldest verdict beyond ${String(MEMO_MAX)} tool_use_ids`, async () => {
    const { rt, app } = await rig();
    for (let i = 0; i <= MEMO_MAX; i++) {
      await rt.dispatch('tool.call', bash('npm test', `toolu_memo${String(i)}`));
    }
    const check = (id: string): Promise<unknown> =>
      rt.dispatch('tool.check', { tool: 'Bash', tool_use_id: id, input: { command: 'npm test' } });
    const before = app.requestsTo('/v1/danger/classify').length;
    await check(`toolu_memo${String(MEMO_MAX)}`);
    expect(app.requestsTo('/v1/danger/classify')).toHaveLength(before);
    await check('toolu_memo0');
    expect(app.requestsTo('/v1/danger/classify')).toHaveLength(before + 1);
  }, 30_000);
});
