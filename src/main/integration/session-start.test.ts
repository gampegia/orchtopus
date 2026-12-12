// Session start and resume on the M2 path (spec 2.3, 2.4, 2.7; plan Task 20c): the real startup
// on the fake CLI; the M2 parts pass through recording mocks, so the test sees their order.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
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
import { getSession } from '../store/projections';
import type { RunningApp } from '../startup';
import deciding from '../base-setup/fixtures/validate-deciding.json';
import { buildAppAssets, createAppRig, type AppAssets, type AppRig } from './testing';

const record = vi.hoisted(() => ({ order: [] as string[] }));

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
    appendFileSync(
      debugLogFile(rig.paths, id),
      `${new Date().toISOString()} [DEBUG] hooks module acme-probe@acme-market, ${GUARD_ID} tool.call settled in 3.1ms\n`,
    );
    await app.chains.check();
    await waitFor(() => rig.fake.argv().some((argv) => argv[0] === 'stop' && argv[1] === shortId));
    expect(app.ctx.sessionView(id)?.modsNotice?.text).toContain('acme-probe@acme-market');

    const next = await startOne(app, projectId, 'report-export');
    const settings = readJson(sessionFiles(rig.paths, next).settings) as ClaudeSettings;
    expect(settings.enabledPlugins).toEqual({ 'acme-probe@acme-market': false });
    expect(app.ctx.sessionView(next)?.modsNotice?.text).toContain('acme-probe@acme-market');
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
    const id = await startOne(app, await rig.addProject(app), 'upload-fix');
    expect(app.ctx.sessionView(id)?.terminal.status).toBe('none');
    await app.ptyWrite(id, 'go on\r');
    const claudeSessionId = getSession(app.store.db, id)?.claudeSessionId ?? '';
    expect(attached).toEqual([claudeSessionId]);
    const terminalId = app.ctx.sessionView(id)?.terminal.id ?? '';
    await waitFor(() => (app.terminals.get(terminalId)?.replay() ?? '').includes('go on'));
  });
});
