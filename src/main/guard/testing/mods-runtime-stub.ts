// A stand-in for Claude Code's mods runtime, for the guard tests (plan Task 12, step 3). It loads
// the built register.mjs and the spike's user mods, chains their hooks in load order (the guard
// first), and gives each hook a `$` backed by the fake app of Task 10 (hello, classify, cases),
// a real temp state folder, a fake clock and a stubbed `$.process.run` whose `verify` runs the
// helper's real verify command and whose `classify` answers from the test's verdict table.
//
// What it models of the real runtime (mods docs, types of 2.1.332): `on(event, matcher?, hook)`
// with `.catch(handler)`; `next(e)` with `origin`, `called`, `signal` and `budget`; a hook that
// throws is replaced by its `.catch` (or skipped); `$.clock.sleep` counts against the hook's
// 10 s budget, other `$` calls do not; every `$.process.run` and `$.env.set` of a mod is itself
// an event that runs through the chain with that mod as `next.origin`. Test-only.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GUARD_NAME, type GuardApi } from '../../../guard-mod/register';
import type { HelperIo } from '../../../hook-helper/io';
import { runVerify } from '../../../hook-helper/modes/guard-commands';
import type { FakeApp, FakeClock } from '../../../hook-helper/testing/fake-app';
import type { Verdict } from '../../../shared/cases';

type Event = Record<string, unknown>;

export interface StubNext {
  (e: Event): Promise<unknown>;
  readonly origin: { plugin: string; tier: string };
  readonly called: boolean;
  readonly error?: { kind: string; message: string };
  readonly signal: AbortSignal;
  readonly budget: { readonly remainingMs: number };
}

export interface StubApi extends GuardApi {
  env: GuardApi['env'] & { set(name: string, value?: string): Promise<unknown> };
  ui: { log(text: string, options?: unknown): void };
  tool: { call(input: Event): Promise<unknown> };
  session: GuardApi['session'] & { id(): Promise<string> };
}

type Hook = ($: StubApi, e: Event, next: StubNext) => unknown;

export interface Registration {
  mod: string;
  event: string;
  matcher: unknown;
  hook: Hook;
  catchHandler: Hook | null;
}

export interface LoadedMod {
  name: string;
  registrations: Registration[];
}

/** The hook budget of the reference page's limits table. */
export const HOOK_BUDGET_MS = 10_000;
/** A .catch handler's budget. */
export const CATCH_BUDGET_MS = 1_000;

let loadCount = 0;

async function loadModule(name: string, file: string): Promise<LoadedMod> {
  const loaded = (await import(pathToFileURL(file).href)) as {
    register: (on: (...args: unknown[]) => unknown) => void;
  };
  const registrations: Registration[] = [];
  loaded.register((event: unknown, matcherOrHook: unknown, maybeHook?: unknown) => {
    const hook = (maybeHook ?? matcherOrHook) as Hook;
    const registration: Registration = {
      mod: name,
      event: String(event),
      matcher: maybeHook === undefined ? null : matcherOrHook,
      hook,
      catchHandler: null,
    };
    registrations.push(registration);
    return {
      catch: (handler: Hook) => {
        registration.catchHandler = handler;
      },
    };
  });
  return { name, registrations };
}

/** Loads a fresh copy of the built guard, so its memo and hello cache start empty. */
export async function loadGuard(file: string): Promise<LoadedMod> {
  loadCount += 1;
  const copy = join(dirname(file), `register-${String(loadCount)}.mjs`);
  copyFileSync(file, copy);
  return loadModule(GUARD_NAME, copy);
}

/** Loads one of the spike's user mods (`spikes/mods-guard/mods/<name>`). */
export async function loadMod(dir: string): Promise<LoadedMod> {
  return loadModule(basename(dir), join(dir, 'hooks', 'register.mjs'));
}

function matchesOne(rule: unknown, value: unknown): boolean {
  if (Array.isArray(rule)) return rule.some((item) => matchesOne(item, value));
  if (rule instanceof RegExp) return rule.test(String(value));
  return rule === value;
}

function matches(matcher: unknown, e: Event): boolean {
  if (matcher === null || typeof matcher !== 'object') return true;
  return Object.entries(matcher as Record<string, unknown>).every(([key, rule]) =>
    matchesOne(rule, e[key]),
  );
}

export interface ProcessCall {
  plugin: string;
  argv: string[];
  mode: string | null;
  stdin: string | undefined;
  env: Record<string, string> | undefined;
  timeoutMs: number | undefined;
}

export type HelperBehaviour = 'ok' | 'throw' | 'timeout' | 'garbage';

export interface RuntimeOptions {
  app: FakeApp;
  clock: FakeClock;
  stateRoot: string;
  sessionId: string;
  cwd?: string;
  /** The verdict the app's classify route and the helper's classify give for a call. */
  verdictFor?: (tool: string, input: unknown) => Verdict;
}

export const SYSTEM_ROOT = 'C:\\Windows';

export class ModsRuntime {
  readonly app: FakeApp;
  readonly clock: FakeClock;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly processCalls: ProcessCall[] = [];
  /** Tool calls and runs that reached core: the tool ran. */
  readonly coreRuns: { event: string; e: Event }[] = [];
  readonly logs: { plugin: string; text: string }[] = [];
  readonly failures: { mod: string; event: string; message: string }[] = [];
  verdictFor: (tool: string, input: unknown) => Verdict;
  helper: { classify: HelperBehaviour; verify: HelperBehaviour } = {
    classify: 'ok',
    verify: 'ok',
  };
  /** What one child process costs on the clock (K8: about 150 ms). */
  processCostMs = 150;
  coreDecision: 'allow' | 'ask' | 'deny' = 'allow';
  /** `$.clock.now` rejects, so a hook that needs it throws and its .catch handler runs. */
  clockFails = false;
  /** Core throws for these events (after next.called is set), as a failing tool would. */
  coreThrows = new Set<string>();
  /** How often core ran per event. */
  readonly coreCalls = new Map<string, number>();
  /** From this clock time (ms since start) on, next.signal reads as aborted. */
  abortAtElapsedMs: number | null = null;
  private mods: LoadedMod[] = [];

  constructor(options: RuntimeOptions) {
    this.app = options.app;
    this.clock = options.clock;
    this.cwd = options.cwd ?? 'C:\\work\\acme-app';
    this.verdictFor = options.verdictFor ?? (() => ({ kind: 'pass' }));
    this.env = {
      ORCHTOPUS_SESSION: options.sessionId,
      ORCHTOPUS_STATE: options.stateRoot,
      SystemRoot: SYSTEM_ROOT,
    };
  }

  use(mods: readonly LoadedMod[]): this {
    this.mods = [...mods];
    return this;
  }

  /** Child processes of the guard by mode (`verify`, `classify`, `ping`). */
  helperRuns(mode: string): ProcessCall[] {
    return this.processCalls.filter((call) => call.mode === mode);
  }

  /** Runs one event through the chain; `origin` is who raised it (the engine by default). */
  dispatch(
    event: string,
    e: Event,
    origin: { plugin: string; tier: string } = { plugin: 'engine', tier: 'core' },
  ): Promise<unknown> {
    const chain = this.mods
      .flatMap((mod) => mod.registrations)
      .filter((reg) => reg.event === event && matches(reg.matcher, e));
    const run = async (index: number, current: Event): Promise<unknown> => {
      const reg = chain[index];
      if (reg === undefined) return this.core(event, current, origin.plugin);
      let called = false;
      const budget = { remainingMs: HOOK_BUDGET_MS };
      const next = this.makeNext(
        (x) => {
          called = true;
          return run(index + 1, x);
        },
        origin,
        budget,
        () => called,
      );
      try {
        return await reg.hook(this.api(reg.mod, budget), current, next);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failures.push({ mod: reg.mod, event, message });
        if (reg.catchHandler === null) return run(index + 1, current);
        const catchBudget = { remainingMs: CATCH_BUDGET_MS };
        const catchNext = this.makeNext(
          (x) => run(index + 1, x),
          origin,
          catchBudget,
          () => called,
          { kind: 'threw', message },
        );
        return reg.catchHandler(this.api(reg.mod, catchBudget), current, catchNext);
      }
    };
    return run(0, e);
  }

  private makeNext(
    call: (e: Event) => Promise<unknown>,
    origin: { plugin: string; tier: string },
    budget: { remainingMs: number },
    called: () => boolean,
    error?: { kind: string; message: string },
  ): StubNext {
    const next = (e: Event): Promise<unknown> => call(e);
    Object.defineProperty(next, 'called', { get: called });
    return Object.assign(next, {
      origin,
      signal: this.signal(),
      budget,
      ...(error === undefined ? {} : { error }),
    }) as unknown as StubNext;
  }

  private signal(): AbortSignal {
    const aborted = (): boolean =>
      this.abortAtElapsedMs !== null && this.clock.elapsedMs() >= this.abortAtElapsedMs;
    return Object.defineProperty({}, 'aborted', { get: aborted }) as AbortSignal;
  }

  private async core(event: string, e: Event, plugin: string): Promise<unknown> {
    this.coreCalls.set(event, (this.coreCalls.get(event) ?? 0) + 1);
    if (this.coreThrows.has(event)) throw new Error(`${event} failed in core`);
    switch (event) {
      case 'tool.call':
      case 'tool.run':
        this.coreRuns.push({ event, e });
        return { result: { stdout: 'CORE_RAN', stderr: '', interrupted: false } };
      case 'tool.check':
      case 'tool.judge':
        return { decision: this.coreDecision };
      case 'plugin.register':
        return { allow: true };
      case 'process.run':
        return { value: await this.runProcess(e, plugin) };
      case 'env.set': {
        const name = String(e['name']);
        this.env[name] = typeof e['value'] === 'string' ? e['value'] : undefined;
        return { value: undefined };
      }
      default:
        return { value: undefined };
    }
  }

  /** A mods API call that is itself an event: through the chain, `{ value }` or `{ deny }`. */
  private async op(event: string, e: Event, plugin: string): Promise<unknown> {
    const result = (await this.dispatch(event, e, { plugin, tier: 'user' })) as {
      value?: unknown;
      deny?: string;
    };
    if (typeof result.deny === 'string') throw new Error(`$.${event}: ${result.deny}`);
    return result.value;
  }

  private api(plugin: string, budget: { remainingMs: number }): StubApi {
    return {
      env: {
        get: (name) => Promise.resolve(this.env[name]),
        set: (name, value) => this.op('env.set', { name, value }, plugin),
      },
      fs: {
        read: (path) => {
          try {
            return Promise.resolve(readFileSync(path, 'utf8'));
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        write: (path, text) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
          return Promise.resolve();
        },
      },
      http: { fetch: (url, init) => this.fetch(url, init) },
      process: {
        run: async (argv, init) =>
          (await this.op('process.run', { argv: [...argv], init }, plugin)) as {
            exitCode: number;
            stdout: string;
          },
      },
      clock: {
        now: () =>
          this.clockFails
            ? Promise.reject(new Error('clock unavailable'))
            : Promise.resolve(this.clock.nowMs()),
        sleep: async (ms) => {
          budget.remainingMs -= ms;
          await this.clock.sleep(ms);
          if (budget.remainingMs < 0) throw new Error('the hook ran over its budget');
        },
      },
      session: {
        cwd: () => Promise.resolve(this.cwd),
        id: () => Promise.resolve('demo-claude-session'),
      },
      ui: {
        log: (text) => {
          this.logs.push({ plugin, text });
        },
      },
      tool: { call: (input) => this.dispatch('tool.call', input, { plugin, tier: 'user' }) },
    };
  }

  private async fetch(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; ok: boolean; headers: Record<string, string>; text: string }> {
    const parsed = new URL(url);
    const body = init?.body ?? null;
    if (parsed.pathname === '/v1/danger/classify' && body !== null) {
      const request = JSON.parse(body) as { tool: string; input: unknown };
      this.app.verdict = this.verdictFor(request.tool, request.input);
    }
    const auth = init?.headers?.['authorization'];
    const token = auth?.startsWith('Bearer ') === true ? auth.slice(7) : null;
    const response =
      init?.method === 'POST'
        ? await this.app.post(url, token ?? '', body ?? '', 30_000)
        : await this.app.get(url, token, 30_000);
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: {},
      text: response.body,
    };
  }

  private helperMode(argv: readonly string[]): string | null {
    if (argv[0]?.toLowerCase().endsWith('\\system32\\ping.exe') === true) return 'ping';
    const isCmd = argv[0]?.toLowerCase().endsWith('\\system32\\cmd.exe') === true;
    const launcher = argv[3] ?? '';
    return isCmd && argv[1] === '/d' && argv[2] === '/c' && launcher.endsWith('orchtopus-hook.cmd')
      ? (argv[4] ?? null)
      : null;
  }

  private async runProcess(
    e: Event,
    plugin: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const argv = (e['argv'] as string[] | undefined) ?? [];
    const init = (e['init'] ?? {}) as {
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
    };
    const mode = this.helperMode(argv);
    this.processCalls.push({
      plugin,
      argv: [...argv],
      mode,
      stdin: init.stdin,
      env: init.env,
      timeoutMs: init.timeoutMs,
    });
    await Promise.resolve();
    const behaviour =
      mode === 'verify' ? this.helper.verify : mode === 'classify' ? this.helper.classify : 'ok';
    if (behaviour === 'throw') throw new Error(`$.process.run(${argv[0] ?? ''}) failed to start`);
    if (behaviour === 'timeout') {
      const limit = init.timeoutMs ?? 30_000;
      this.clock.advance(limit);
      throw new Error(
        `$.process.run(${argv[0] ?? ''}) aborted: still running after ${String(limit)}ms`,
      );
    }
    if (mode === 'ping') {
      // ping -n N: N echoes a second apart, so about N - 1 seconds.
      this.clock.advance(Math.max(0, Number(argv[2] ?? '1') - 1) * 1000);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    this.clock.advance(this.processCostMs);
    if (behaviour === 'garbage') return { exitCode: 0, stdout: 'not json', stderr: '' };
    if (mode === 'verify') {
      const io: HelperIo = {
        argv: ['verify'],
        stdin: init.stdin ?? '',
        env: { ORCHTOPUS_STATE: init.env?.['ORCHTOPUS_STATE'] },
        now: () => this.clock.now(),
        sleep: (ms) => this.clock.sleep(ms),
        nonce: () => '0'.repeat(32),
        get: () => Promise.reject(new Error('no network in verify')),
        post: () => Promise.reject(new Error('no network in verify')),
        readFile: (path) => readFileSync(path, 'utf8'),
        classify: () => Promise.reject(new Error('verify never classifies')),
      };
      const result = runVerify(io);
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: '' };
    }
    if (mode === 'classify') {
      const request = JSON.parse(init.stdin ?? '{}') as { tool: string; input: unknown };
      return {
        exitCode: 0,
        stdout: JSON.stringify(this.verdictFor(request.tool, request.input)),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

/** Problems that keep a built hooks module from loading: imports and Node module names. */
export function bundleProblems(code: string): string[] {
  const problems: string[] = [];
  if (/^\s*import[\s{*'"]/m.test(code)) problems.push('an import statement');
  if (/\bimport\s*\(/.test(code)) problems.push('a dynamic import');
  if (/\brequire\s*\(/.test(code)) problems.push('a require call');
  if (code.includes('node:')) problems.push('"node:" text');
  return problems;
}

function topLevelFunctions(code: string): Set<string> {
  return new Set(
    [...code.matchAll(/^(?:async\s+)?function\s+([\w$]+)\s*\(/gm)].map((m) => m[1] ?? ''),
  );
}

/**
 * The validator's rules from the mods spike (Q4): every on() event is a string literal, and
 * every hook and .catch handler named in register() is a function declared at the top of the
 * file. Here, stricter than the validator, every .catch handler is such a named function.
 */
export function validatorProblems(code: string): string[] {
  const start = code.search(/^function register\s*\(/m);
  if (start === -1) return ['no top-level register function'];
  const body = code.slice(start);
  const functions = topLevelFunctions(code);
  const problems: string[] = [];
  for (const call of body.matchAll(/\bon\(([^;]*?)\)(?=\.catch|;|\n)/g)) {
    const args = (call[1] ?? '').split(',').map((arg) => arg.trim());
    const event = args[0] ?? '';
    if (!/^(['"])[^'"]*\1$/.test(event))
      problems.push(`on() event is not a string literal: ${event}`);
    const hook = args[args.length - 1] ?? '';
    if (!functions.has(hook)) problems.push(`hook is not a top-level function: ${hook}`);
  }
  for (const handler of body.matchAll(/\.catch\(\s*([^)]*?)\s*\)/g)) {
    const name = handler[1] ?? '';
    if (!functions.has(name)) problems.push(`.catch handler is not a top-level function: ${name}`);
  }
  return problems;
}
