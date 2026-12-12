// Session start and resume on the M2 path (spec 2.3, 2.4, 2.7; plan Task 20c): the real startup
// on the fake CLI; the M2 parts pass through recording mocks, so the test sees their order.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_UPDATE_COMMAND } from '../../shared/claude-version';
import type { AgentAdapter } from '../adapter/agent-adapter';
import { createBackgroundAdapter } from '../adapter/background-adapter';
import { sleep, waitFor } from '../adapter/testing';
import { HttpError } from '../api/router';
import { GUARD_ID } from '../base-setup/chain-check';
import type { ClaudeSettings, SessionContextFile } from '../base-setup/settings';
import { debugLogFile, sessionFiles } from '../data-folder';
import { readEvents } from '../store/event-log';
import { getSession, listSessions } from '../store/projections';
import { aheadNotice } from '../sessions/chain-watch';
import { MODS_UNREADABLE_MESSAGE } from '../sessions/start-checks';
import type { RunningApp } from '../startup';
import deciding from '../base-setup/fixtures/validate-deciding.json';
import { git } from '../test-helpers/temp-repo';
import { buildAppAssets, createAppRig, type AppAssets, type AppRig } from './testing';

const record = vi.hoisted(() => ({
  order: [] as string[],
  /** Runs on each mods detection (a test acts between the start's checks). */
  onDetect: null as (() => void) | null,
}));

vi.mock('../../shared/claude-version', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../shared/claude-version')>();
  return {
    ...real,
    assertSupportedClaudeVersion: (version: string | null) => {
      record.order.push('assertSupportedClaudeVersion');
      const assert: (v: string | null) => asserts v is string = real.assertSupportedClaudeVersion;
      assert(version);
    },
  };
});
vi.mock('../guard/integrity', async (importOriginal) => {
  const real = await importOriginal<typeof import('../guard/integrity')>();
  return {
    ...real,
    prepareGuardForStart: (...args: Parameters<typeof real.prepareGuardForStart>) => {
      record.order.push('prepareGuardForStart');
      return real.prepareGuardForStart(...args);
    },
  };
});
vi.mock('../base-setup/fallback-c', async (importOriginal) => {
  const real = await importOriginal<typeof import('../base-setup/fallback-c')>();
  return {
    ...real,
    detectDecidingMods: (...args: Parameters<typeof real.detectDecidingMods>) => {
      record.order.push('detectDecidingMods');
      record.onDetect?.();
      return real.detectDecidingMods(...args);
    },
    planFallbackC: (...args: Parameters<typeof real.planFallbackC>) => {
      record.order.push('planFallbackC');
      return real.planFallbackC(...args);
    },
  };
});
vi.mock('../base-setup/settings', async (importOriginal) => {
  const real = await importOriginal<typeof import('../base-setup/settings')>();
  return {
    ...real,
    writeSessionFiles: (...args: Parameters<typeof real.writeSessionFiles>) => {
      record.order.push('writeSessionFiles');
      return real.writeSessionFiles(...args);
    },
  };
});
vi.mock('../base-setup/launch-flags', async (importOriginal) => {
  const real = await importOriginal<typeof import('../base-setup/launch-flags')>();
  return {
    ...real,
    sessionLaunchFlags: (...args: Parameters<typeof real.sessionLaunchFlags>) => {
      record.order.push('sessionLaunchFlags');
      return real.sessionLaunchFlags(...args);
    },
  };
});
vi.mock('../cases/case-service', async (importOriginal) => {
  const real = await importOriginal<typeof import('../cases/case-service')>();
  return {
    ...real,
    createCaseService: (...args: Parameters<typeof real.createCaseService>) => {
      const service = real.createCaseService(...args);
      return {
        ...service,
        onSessionResumed: (sessionId: string) => {
          record.order.push(`onSessionResumed:${sessionId}`);
          service.onSessionResumed(sessionId);
        },
      };
    },
  };
});

const SIZE = { cols: 120, rows: 30 };
const PROBE = 'acme-probe@acme-market';
const aheadLine = (): string =>
  `${new Date().toISOString()} [DEBUG] hooks module ${PROBE}, ${GUARD_ID} tool.call settled in 3.1ms\n`;
const M2_ORDER = [
  'assertSupportedClaudeVersion',
  'prepareGuardForStart',
  'detectDecidingMods',
  'planFallbackC',
  'writeSessionFiles',
  'sessionLaunchFlags',
];

let assets: AppAssets;
let rig: AppRig;

beforeAll(async () => {
  assets = await buildAppAssets();
}, 120_000);

afterAll(() => {
  assets.dir.remove();
});

beforeEach(async () => {
  record.order.length = 0;
  record.onDetect = null;
  rig = await createAppRig(assets);
});

afterEach(async () => {
  delete process.env['ORCH_FAKE_VERSION'];
  await rig.close();
});

/** The first index of each name, checked to rise in the given order. */
function expectInOrder(order: readonly string[], names: readonly string[]): void {
  const at = names.map((name) => order.indexOf(name));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function bgCalls(): string[][] {
  return rig.fake.argv().filter((argv) => argv.includes('--bg'));
}

async function startOne(app: RunningApp, projectId: string, task: string): Promise<string> {
  const view = await app.sessions.start(rig.startInput(projectId, task));
  expect(view.state).not.toBe('failed');
  return view.id;
}

describe('session start', { timeout: 120_000 }, () => {
  it('a start on 2.1.331 is refused with the update command and logs no session.created', async () => {
    process.env['ORCH_FAKE_VERSION'] = '2.1.331';
    const app = await rig.start();
    const projectId = await rig.addProject(app);
    const error = await app.sessions.start(rig.startInput(projectId, 'upload-fix')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(409);
    expect((error as HttpError).message).toContain(CLAUDE_UPDATE_COMMAND);
    expect(readEvents(app.store.db).some((e) => e.type === 'session.created')).toBe(false);
    expect(bgCalls()).toHaveLength(0);
  });

  it('start and resume run assertSupportedClaudeVersion, prepareGuardForStart, detectDecidingMods and planFallbackC, then write the session files with the project allow rules, protected branches, gitExe and hooksDir, then pass sessionLaunchFlags', async () => {
    const app = await rig.start();
    const projectId = await rig.addProject(app);
    app.rules.add(projectId, 'Bash(npm test:*)', 'case-seed');
    record.order.length = 0;
    const id = await startOne(app, projectId, 'upload-fix');
    expectInOrder(record.order, M2_ORDER);

    const files = sessionFiles(rig.paths, id);
    const settings = readJson(files.settings) as ClaudeSettings;
    expect(settings.permissions.allow).toContain('Bash(npm test:*)');
    const context = readJson(files.context) as SessionContextFile;
    expect(context.protectedBranches).toContain('main');
    expect(context.gitExe).toMatch(/git(\.exe)?$/i);
    expect(context.hooksDir).toBe(rig.paths.noHooksDir);
    const flags = ['--plugin-dir', rig.paths.guardDir, '--debug-file', debugLogFile(rig.paths, id)];
    const start = bgCalls().at(-1) ?? [];
    expect(start.join('\n')).toContain(flags.join('\n'));

    await app.sessions.stop(id);
    await app.poller.pollNow();
    record.order.length = 0;
    await app.sessions.open(id, SIZE, { resume: true });
    expectInOrder(record.order, M2_ORDER);
    const resume = bgCalls().at(-1) ?? [];
    expect(resume).toContain('--resume');
    expect(resume.join('\n')).toContain(flags.join('\n'));
  });

  it('resume calls onSessionResumed', async () => {
    const app = await rig.start();
    const id = await startOne(app, await rig.addProject(app), 'upload-fix');
    await app.sessions.stop(id);
    await app.poller.pollNow();
    record.order.length = 0;
    await app.sessions.open(id, SIZE, { resume: true });
    expect(record.order).toContain(`onSessionResumed:${id}`);
  });

  it('the fallback notice reaches SessionView.modsNotice', async () => {
    // Not fake.folder: that rewrites the fake's trust list and would drop the repository.
    const installPath = join(rig.fake.root, 'plugins', 'acme-notes');
    mkdirSync(installPath, { recursive: true });
    rig.setMods({
      list: [{ id: 'acme-notes@synced', scope: 'synced', enabled: true, installPath }],
      validate: { [installPath]: deciding },
    });
    const app = await rig.start();
    const id = await startOne(app, await rig.addProject(app), 'upload-fix');
    const notice = app.ctx.sessionView(id)?.modsNotice;
    expect(notice?.chip).toBe('1 mod off');
    expect(notice?.text).toContain('acme-notes@synced');
    expect(app.ctx.snapshot().sessions.find((s) => s.id === id)?.modsNotice).toEqual(notice);
    const settings = readJson(sessionFiles(rig.paths, id).settings) as ClaudeSettings;
    expect(settings.enabledPlugins).toEqual({ 'acme-notes@synced': false });
  });

  it('a debug log whose chain shows a deciding mod ahead of the guard stops the session, and the next start disables that mod', async () => {
    const app = await rig.start();
    const projectId = await rig.addProject(app);
    const id = await startOne(app, projectId, 'upload-fix');
    const shortId = getSession(app.store.db, id)?.shortId ?? '';
    appendFileSync(debugLogFile(rig.paths, id), aheadLine());
    await app.chains.check();
    await waitFor(() => rig.fake.argv().some((argv) => argv[0] === 'stop' && argv[1] === shortId));
    expect(app.ctx.sessionView(id)?.modsNotice).toEqual({
      chip: 'Stopped: mod ahead',
      text: 'acme-probe@acme-market ran ahead of the Orchtopus guard, so this session was stopped. The next start turns it off.',
      severity: 'red',
    });

    const next = await startOne(app, projectId, 'report-export');
    const settings = readJson(sessionFiles(rig.paths, next).settings) as ClaudeSettings;
    expect(settings.enabledPlugins).toEqual({ [PROBE]: false });
  });

  it('a chain line written while the start still runs stops the session on a later tick, once the start is done', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const real = createBackgroundAdapter({
      cmd: rig.fake.cmd,
      now: Date.now,
      sleep,
      spawnPty: rig.deps().spawnPty,
    });
    const adapter: AgentAdapter = {
      ...real,
      start: async (input) => {
        const result = await real.start(input);
        started = true;
        // The start action stays pending: a stop now is refused as "still starting".
        await held;
        return result;
      },
    };
    const lines: string[] = [];
    // The real case tick, not a hand-made check: removing chains.check from it turns this red.
    const app = await rig.start({ adapter, caseTickMs: 50, log: (line) => lines.push(line) });
    const projectId = await rig.addProject(app);
    const starting = app.sessions.start(rig.startInput(projectId, 'upload-fix'));
    await waitFor(() => started);
    const id = listSessions(app.store.db)[0]?.id ?? '';
    appendFileSync(debugLogFile(rig.paths, id), aheadLine());
    await waitFor(() => lines.some((line) => line.includes('the stop failed')));
    expect(rig.fake.argv().some((argv) => argv[0] === 'stop')).toBe(false);
    expect(app.ctx.sessionView(id)?.modsNotice).toBeNull();
    release();
    await starting;
    const shortId = getSession(app.store.db, id)?.shortId ?? '';
    await waitFor(() => rig.fake.argv().some((argv) => argv[0] === 'stop' && argv[1] === shortId));
    await waitFor(() => app.ctx.sessionView(id)?.modsNotice?.chip === 'Stopped: mod ahead');
    expect(app.ctx.sessionView(id)?.modsNotice).toEqual(aheadNotice([PROBE]));
  });

  it('an unreadable plugin list refuses the start before the session or its worktree exist', async () => {
    rig.setMods({ listFails: true });
    const app = await rig.start();
    const projectId = await rig.addProject(app);
    const error = await app.sessions.start(rig.startInput(projectId, 'upload-fix')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(409);
    expect((error as HttpError).message).toBe(
      'Orchtopus could not read your Claude Code mods (claude plugin list), so it cannot check that its guard runs first. Try again; if this keeps happening, check that claude plugin list --json works.',
    );
    expect((error as HttpError).message).toBe(MODS_UNREADABLE_MESSAGE);
    expect(readEvents(app.store.db).some((e) => e.type === 'session.created')).toBe(false);
    expect(existsSync(join(rig.repo.root, '.claude', 'worktrees', 'upload-fix'))).toBe(false);
    expect(bgCalls()).toHaveLength(0);
  });

  it('a deciding project mod that only the worktree enables is off in the session', async () => {
    const lint = 'acme-lint@acme-market';
    const installPath = join(rig.fake.root, 'plugins', 'acme-lint');
    mkdirSync(installPath, { recursive: true });
    rig.setMods({
      // Listed only in a folder whose checkout holds the project settings that enable it.
      list: [
        {
          id: lint,
          scope: 'project',
          enabled: true,
          installPath,
          fakeIfFile: '.claude/settings.json',
        },
      ],
      validate: { [installPath]: deciding },
    });
    const settingsFile = join(rig.repo.root, '.claude', 'settings.json');
    mkdirSync(join(rig.repo.root, '.claude'), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ enabledPlugins: { [lint]: true } }));
    git(rig.repo.root, ['add', '.claude/settings.json']);
    git(rig.repo.root, ['commit', '--quiet', '-m', 'enable acme-lint']);
    // The base branch has it; the main folder's checkout does not any more.
    rmSync(settingsFile);
    const app = await rig.start();
    const id = await startOne(app, await rig.addProject(app), 'upload-fix');
    const settings = readJson(sessionFiles(rig.paths, id).settings) as ClaudeSettings;
    expect(settings.enabledPlugins).toEqual({ [lint]: false });
    expect(app.ctx.sessionView(id)?.modsNotice?.text).toContain(lint);
  });

  it('an allow rule added while the start runs reaches the session files', async () => {
    const app = await rig.start();
    const projectId = await rig.addProject(app);
    let detections = 0;
    record.onDetect = () => {
      detections += 1;
      // The second list is the worktree check: after the start read the allow rules.
      if (detections === 2) app.rules.add(projectId, 'Bash(npm test:*)', 'case-seed');
    };
    const id = await startOne(app, projectId, 'upload-fix');
    expect(detections).toBeGreaterThanOrEqual(2);
    const settings = readJson(sessionFiles(rig.paths, id).settings) as ClaudeSettings;
    expect(settings.permissions.allow).toContain('Bash(npm test:*)');
  });

  it('the fallback notice survives an app restart while the session runs', async () => {
    const installPath = join(rig.fake.root, 'plugins', 'acme-notes');
    mkdirSync(installPath, { recursive: true });
    rig.setMods({
      list: [{ id: 'acme-notes@synced', scope: 'synced', enabled: true, installPath }],
      validate: { [installPath]: deciding },
    });
    const first = await rig.start();
    const id = await startOne(first, await rig.addProject(first), 'upload-fix');
    const notice = first.ctx.sessionView(id)?.modsNotice;
    expect(notice?.chip).toBe('1 mod off');
    await first.close();
    const second = await rig.start();
    // The process outlived the app (running or idle, never stopped).
    expect(['running', 'idle']).toContain(second.ctx.sessionView(id)?.state);
    expect(second.ctx.snapshot().sessions.find((s) => s.id === id)?.modsNotice).toEqual(notice);
  });

  it('PTY delivery to a session without an attached terminal attaches through AgentAdapter.attach', async () => {
    const attached: string[] = [];
    const real = createBackgroundAdapter({
      cmd: rig.fake.cmd,
      now: Date.now,
      sleep,
      spawnPty: rig.deps().spawnPty,
    });
    const adapter: AgentAdapter = {
      ...real,
      attach: (ref, size) => {
        attached.push(ref.sessionId);
        return real.attach(ref, size);
      },
    };
    const app = await rig.start({ adapter });
    // A first prompt, so the session ends its turn and agents shows it idle (typing waits for it).
    const input = { ...rig.startInput(await rig.addProject(app), 'upload-fix'), prompt: 'hello' };
    const id = (await app.sessions.start(input)).id;
    expect(app.ctx.sessionView(id)?.terminal.status).toBe('none');
    // The delivery the case service types with: it types once agents shows the session idle.
    app.pty.enqueue('case-pty-1', id, 'go on');
    await waitFor(async () => {
      await app.poller.pollNow();
      app.pty.tick();
      return app.pty.stage('case-pty-1') === 'typed';
    });
    const claudeSessionId = getSession(app.store.db, id)?.claudeSessionId ?? '';
    expect(attached).toEqual([claudeSessionId]);
    const terminalId = app.ctx.sessionView(id)?.terminal.id ?? '';
    await waitFor(() => (app.terminals.get(terminalId)?.replay() ?? '').includes('go on'));
  });
});
