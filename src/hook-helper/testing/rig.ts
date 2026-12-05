// A test rig for the hook helper: a temp state folder, a fake clock, a fake app on it and an
// io that talks to that app. Fixtures come from the recorded 2.1.332 hook payloads (K7).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeTempDir, type TempDir } from '../../main/store/testing';
import type { Classify } from '../../shared/cases';
import { parseParkRecord, type ParkRecord } from '../../shared/park-record';
import { withoutBom } from '../input';
import type { HelperIo } from '../io';
import { FakeApp, fakeClock, type FakeClock } from './fake-app';

export const SESSION = 'c0ffee00-0000-4000-8000-0000000000a1';

const FIXTURES = resolve(import.meta.dirname, '../../../tooling/fake-claude/fixtures/2.1.332');

/** The raw text of a recorded hook payload (`PreToolUse.bash`, `PermissionRequest.edit.bom`). */
export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.json`), 'utf8');
}

/** A recorded payload as an object, with fields replaced. */
export function fixture(name: string, patch: Record<string, unknown> = {}): string {
  const value = JSON.parse(withoutBom(fixtureText(name))) as Record<string, unknown>;
  return JSON.stringify({ ...value, ...patch });
}

/** A PreToolUse Bash payload for this command. */
export function bashCall(command: string, extra: Record<string, unknown> = {}): string {
  return fixture('PreToolUse.bash', {
    tool_input: { command, description: 'demo step', ...extra },
  });
}

export const passAll: Classify = () => Promise.resolve({ kind: 'pass' });
export const holdAll: Classify = () => Promise.resolve({ kind: 'hold', ruleIds: ['demo-rule'] });

export interface Rig {
  temp: TempDir;
  state: string;
  clock: FakeClock;
  app: FakeApp;
  env: Record<string, string | undefined>;
  io(argv: string[], stdin: string, overrides?: Partial<HelperIo>): HelperIo;
  parked(): ParkRecord[];
  parkedRaw(): string[];
  spoolLines(): string[];
  remove(): void;
}

export function makeRig(options: { writeFiles?: boolean } = {}): Rig {
  const temp = makeTempDir();
  const state = join(temp.dir, 'state');
  const clock = fakeClock();
  const app = new FakeApp({ stateRoot: state, sessionId: SESSION, clock });
  if (options.writeFiles ?? true) app.writeFiles();
  let nonceCount = 0;
  const env: Record<string, string | undefined> = {
    ORCHTOPUS_STATE: state,
    ORCHTOPUS_SESSION: SESSION,
  };
  const parkedFiles = (): string[] => {
    if (!existsSync(app.paths.parkedDir)) return [];
    return readdirSync(app.paths.parkedDir).map((name) =>
      readFileSync(join(app.paths.parkedDir, name), 'utf8'),
    );
  };
  return {
    temp,
    state,
    clock,
    app,
    env,
    io: (argv, stdin, overrides = {}) => ({
      argv,
      stdin,
      env,
      now: () => clock.now(),
      sleep: (ms) => clock.sleep(ms),
      nonce: () => {
        nonceCount += 1;
        return nonceCount.toString(16).padStart(32, '0');
      },
      get: app.get,
      post: app.post,
      readFile: (path) => readFileSync(path, 'utf8'),
      classify: () => Promise.resolve(holdAll),
      ...overrides,
    }),
    parkedRaw: parkedFiles,
    parked: () =>
      parkedFiles().map((text) => {
        const record = parseParkRecord(JSON.parse(text));
        if (record === null) throw new Error(`invalid park record: ${text}`);
        return record;
      }),
    spoolLines: () => {
      if (!existsSync(app.paths.spoolFile)) return [];
      return readFileSync(app.paths.spoolFile, 'utf8').split('\n').filter(Boolean);
    },
    remove: () => {
      temp.remove();
    },
  };
}
