// The fake claude CLI, driven as real child processes with temp homes. It
// stands in for Claude Code in unit tests, e2e and CI.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkChain } from '../../src/main/base-setup/chain-check';
import { loadFixture } from './fixtures.mjs';
import { hookOutFile, logFile, ranFile } from './store.mjs';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const NODE = process.execPath;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface AgentJson {
  id: string;
  sessionId: string;
  cwd: string;
  kind: string;
  state: string;
  status?: string;
  name: string;
  pid: number;
  startedAt: string;
}

let root = '';
let cfg = '';
let env: NodeJS.ProcessEnv = {};

function run(
  args: string[],
  opts: { cwd?: string; scenario?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], {
      cwd: opts.cwd ?? root,
      env: {
        ...env,
        ...(opts.scenario === undefined ? {} : { ORCH_FAKE_SCENARIO: opts.scenario }),
        ...opts.env,
      },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

interface Interactive {
  child: ChildProcessWithoutNullStreams;
  output: () => string;
  exited: Promise<number | null>;
}

function interactive(args: string[], cwd = root, scenario?: string): Interactive {
  const child = spawn(NODE, [CLI, ...args], {
    cwd,
    env: { ...env, ...(scenario === undefined ? {} : { ORCH_FAKE_SCENARIO: scenario }) },
    windowsHide: true,
  });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  return { child, output: () => out, exited };
}

async function waitFor<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  ms = 10_000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function makeRepo(name: string, trusted = true): Promise<string> {
  const dir = join(root, name);
  await fs.mkdir(dir, { recursive: true });
  if (trusted) {
    const file = join(cfg, '.claude.json');
    let config: { projects?: Record<string, unknown> } = {};
    try {
      config = JSON.parse(await fs.readFile(file, 'utf8')) as typeof config;
    } catch {
      config = {};
    }
    config.projects = {
      ...config.projects,
      [dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
    };
    await fs.writeFile(file, JSON.stringify(config));
  }
  return dir;
}

async function agents(args: string[] = ['--all']): Promise<AgentJson[]> {
  const res = await run(['agents', '--json', ...args]);
  expect(res.code).toBe(0);
  return JSON.parse(res.stdout) as AgentJson[];
}

async function startBg(
  cwd: string,
  args: string[] = ['Reply with the single word OK.'],
  scenario = 'basic',
): Promise<string> {
  const res = await run(['--bg', ...args], { cwd, scenario });
  expect(res.stderr).toBe('');
  expect(res.code).toBe(0);
  const match = /^backgrounded · ([0-9a-f]{8}) · /.exec(res.stdout);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A hook script that records its stdin to `<out>` and optionally denies. */
async function hookScript(name: string, deny: boolean): Promise<string> {
  const file = join(root, `${name}.mjs`);
  const out = join(root, `${name}.jsonl`);
  const reply = deny
    ? JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'No pull requests from sessions.',
        },
      })
    : '';
  await fs.writeFile(
    file,
    [
      "import { appendFileSync } from 'node:fs';",
      'let input = "";',
      "process.stdin.on('data', (d) => (input += d));",
      "process.stdin.on('end', () => {",
      `  appendFileSync(${JSON.stringify(out)}, input.trim() + '\\n');`,
      `  process.stdout.write(${JSON.stringify(reply)});`,
      '});',
    ].join('\n'),
  );
  return file;
}

async function readJsonl(name: string): Promise<Record<string, unknown>[]> {
  try {
    const text = await fs.readFile(join(root, `${name}.jsonl`), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'orch-fake-claude-'));
  cfg = join(root, 'cfg');
  await fs.mkdir(cfg, { recursive: true });
  env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_CONFIG_DIR: cfg };
});

afterEach(async () => {
  await run(['--fake-cleanup']);
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('fake claude CLI', { timeout: 30_000 }, () => {
  it('prints the version', async () => {
    const res = await run(['--version']);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('2.1.332 (Claude Code)');
  });

  it('plugin list waits listDelayMs from plugins.json before it answers', async () => {
    await fs.mkdir(join(cfg, 'fake'), { recursive: true });
    await fs.writeFile(join(cfg, 'fake', 'plugins.json'), JSON.stringify({ listDelayMs: 600 }));
    const began = Date.now();
    const res = await run(['plugin', 'list', '--json']);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(600);
  });

  it('refuses --bg in an untrusted folder', async () => {
    const dir = await makeRepo('acme-app', false);
    const res = await run(['--bg', 'hello'], { cwd: dir });
    expect(res.code).toBe(1);
    expect(res.stdout + res.stderr).toContain('Workspace not trusted');
    expect(await agents()).toEqual([]);
  });

  it('starts a background session that agents --json lists with a sessionId', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir);
    const list = await agents();
    expect(list).toHaveLength(1);
    const entry = list[0];
    expect(entry?.id).toBe(id);
    expect(entry?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry?.sessionId.startsWith(id)).toBe(true);
    expect(entry?.cwd).toBe(dir);
    expect(entry?.kind).toBe('background');
    expect(entry?.name).toBe('acme-app');
    expect(typeof entry?.pid).toBe('number');
    expect(Number.isNaN(Date.parse(entry?.startedAt ?? ''))).toBe(false);
  });

  it('--cwd filters by folder', async () => {
    const app = await makeRepo('acme-app');
    const web = await makeRepo('acme-web');
    const appId = await startBg(app);
    await startBg(web);
    expect(await agents(['--all'])).toHaveLength(2);
    const filtered = await agents(['--all', '--cwd', app]);
    expect(filtered.map((a) => a.id)).toEqual([appId]);
  });

  it('runs a PreToolUse hook from --settings and logs a deny', async () => {
    const dir = await makeRepo('acme-app');
    const deny = await hookScript('deny', true);
    const other = await hookScript('other', false);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash|PowerShell',
              hooks: [{ type: 'command', command: NODE, args: [deny] }],
            },
            { matcher: 'Read', hooks: [{ type: 'command', command: NODE, args: [other] }] },
          ],
        },
      }),
    );
    const id = await startBg(dir, ['--settings', settings, 'Open a pull request.'], 'pr-attempt');
    const calls = await waitFor(async () => {
      const rows = await readJsonl('deny');
      return rows.length > 0 ? rows : undefined;
    });
    const call = calls[0];
    expect(call?.hook_event_name).toBe('PreToolUse');
    expect(call?.tool_name).toBe('Bash');
    expect(JSON.stringify(call?.tool_input)).toContain('gh pr create');
    expect(call?.cwd).toBe(dir);
    const [entry] = await agents();
    expect(call?.session_id).toBe(entry?.sessionId);
    expect(await readJsonl('other')).toEqual([]);

    const view = interactive(['attach', id]);
    await waitFor(() => view.output().includes('No pull requests from sessions.') || undefined);
    view.child.kill();
  });

  it('stop turns the entry into done without status', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir, ['Install the packages.'], 'needs-you');
    await waitFor(async () => ((await agents())[0]?.state === 'blocked' ? true : undefined));
    const [before] = await agents();
    expect(before?.status).toBe('waiting');
    const res = await run(['stop', id]);
    expect(res.code).toBe(0);
    const [after] = await agents();
    expect(after?.state).toBe('done');
    expect(after).not.toHaveProperty('status');
    expect(alive(before?.pid ?? 0)).toBe(false);
  });

  it('resume keeps the saved options', async () => {
    const dir = await makeRepo('acme-app');
    const record = await hookScript('record', false);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }] },
      }),
    );
    const id = await startBg(dir, [
      '--settings',
      settings,
      '--name',
      'report-export',
      '--model',
      'haiku',
      '--effort',
      'low',
      '--permission-mode',
      'manual',
    ]);
    await waitFor(async () => ((await readJsonl('record')).length === 1 ? true : undefined));
    const [first] = await agents();
    expect((await run(['stop', id])).code).toBe(0);

    const res = await run(['--bg', '--resume', first?.sessionId ?? ''], { cwd: dir });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`backgrounded · ${id} · report-export`);
    const starts = await waitFor(async () => {
      const rows = await readJsonl('record');
      return rows.length === 2 ? rows : undefined;
    });
    expect(starts[1]).toMatchObject({
      hook_event_name: 'SessionStart',
      source: 'resume',
      model: 'haiku',
      permission_mode: 'default',
      session_id: first?.sessionId,
    });
    const [resumed] = await agents();
    expect(resumed?.name).toBe('report-export');
    expect(resumed?.sessionId).toBe(first?.sessionId);
    expect(resumed?.pid).not.toBe(first?.pid);
  });

  it('hooks get the env of the --settings file on top of the process env', async () => {
    const dir = await makeRepo('acme-app');
    const script = join(root, 'env.mjs');
    const out = join(root, 'env.jsonl');
    await fs.writeFile(
      script,
      [
        "import { appendFileSync } from 'node:fs';",
        "process.stdin.on('data', () => {});",
        "process.stdin.on('end', () => {",
        '  const e = process.env;',
        `  appendFileSync(${JSON.stringify(out)}, JSON.stringify({ session: e.ORCHTOPUS_SESSION, state: e.ORCHTOPUS_STATE, blank: e.ACME_BLANK ?? null, path: typeof e.PATH }) + '\\n');`,
        '});',
      ].join('\n'),
    );
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        env: {
          ORCHTOPUS_SESSION: 'sess-1',
          ORCHTOPUS_STATE: 'C:\\Users\\demo\\state',
          ACME_BLANK: '',
        },
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: NODE, args: [script] }] }] },
      }),
    );
    await startBg(dir, ['--settings', settings, 'Export the report.']);
    const rows = await waitFor(async () => {
      const list = await readJsonl('env');
      return list.length > 0 ? list : undefined;
    });
    expect(rows[0]).toEqual({
      session: 'sess-1',
      state: 'C:\\Users\\demo\\state',
      blank: '',
      path: 'string',
    });
  });

  it('a second attach takes the session over', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir, ['Install the packages.'], 'needs-you');
    const a = interactive(['attach', id]);
    await waitFor(() => a.output().includes('╭─ fake prompt ─╮') || undefined);
    expect(a.output()).toContain('This command requires approval');

    const b = interactive(['attach', id]);
    expect(await a.exited).toBe(0);
    expect(a.output()).toContain('Session opened in another window');
    await waitFor(() => b.output().includes('╭─ fake prompt ─╮') || undefined);
    expect(b.output()).toContain('This command requires approval');

    b.child.stdin.write('hello there\n');
    await waitFor(() => b.output().includes('fake reply: hello there') || undefined);
    expect(b.output()).toContain('> hello there');
    b.child.kill();
  });

  it('the worker survives the death of the cli process', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir);
    const [entry] = await agents();
    const view = interactive(['attach', id]);
    await waitFor(() => view.output().includes('╭─ fake prompt ─╮') || undefined);
    view.child.kill();
    await view.exited;
    expect(alive(entry?.pid ?? 0)).toBe(true);
    const done = await waitFor(async () => {
      const [e] = await agents();
      return e?.state === 'done' ? e : undefined;
    });
    expect(done.status).toBe('idle');
    expect(alive(entry?.pid ?? 0)).toBe(true);
  });

  it('trust prompt writes the trust key', async () => {
    const dir = await makeRepo('acme-app', false);
    await fs.writeFile(
      join(cfg, '.claude.json'),
      JSON.stringify({ numStartups: 3, projects: { 'C:/elsewhere': { allowedTools: [] } } }),
    );
    const session = interactive([], dir);
    await waitFor(
      () => session.output().includes('Do you trust the files in this folder?') || undefined,
    );
    session.child.stdin.write('1\n');
    await waitFor(() => session.output().includes('╭─ fake prompt ─╮') || undefined);
    session.child.stdin.write('/exit\n');
    expect(await session.exited).toBe(0);
    const config = JSON.parse(await fs.readFile(join(cfg, '.claude.json'), 'utf8')) as {
      numStartups: number;
      projects: Record<string, Record<string, unknown>>;
    };
    expect(config.numStartups).toBe(3);
    expect(config.projects['C:/elsewhere']).toEqual({ allowedTools: [] });
    expect(config.projects[dir.replace(/\\/g, '/')]?.hasTrustDialogAccepted).toBe(true);
    expect((await run(['--bg', 'hello'], { cwd: dir })).code).toBe(0);
  });

  it('trust-select: Enter accepts trust like the real select list', async () => {
    const dir = await makeRepo('acme-web', false);
    const session = interactive([], dir, 'trust-select');
    await waitFor(
      () => session.output().includes('Do you trust the files in this folder?') || undefined,
    );
    // Typed text is ignored by the select list; the Enter confirms 'Yes, proceed'.
    session.child.stdin.write('/exit\n');
    await waitFor(() => session.output().includes('╭─ fake prompt ─╮') || undefined);
    session.child.stdin.write('/exit\n');
    expect(await session.exited).toBe(0);
    expect((await run(['--bg', 'hello'], { cwd: dir })).code).toBe(0);
  });

  it('trust-select: 2 declines trust', async () => {
    const dir = await makeRepo('docs-site', false);
    const session = interactive([], dir, 'trust-select');
    await waitFor(
      () => session.output().includes('Do you trust the files in this folder?') || undefined,
    );
    session.child.stdin.write('2\n');
    expect(await session.exited).not.toBe(0);
    expect((await run(['--bg', 'hello'], { cwd: dir })).code).toBe(1);
  });
  it('ORCH_FAKE_SCENARIOS picks the scenario by session name', async () => {
    const dir = await makeRepo('acme-app');
    const scenarios = { 'upload-fix': 'needs-you' };
    const opts = { cwd: dir, env: { ORCH_FAKE_SCENARIOS: JSON.stringify(scenarios) } };
    expect((await run(['--bg', '--name', 'upload-fix', 'Install.'], opts)).code).toBe(0);
    expect((await run(['--bg', '--name', 'report-export', 'Export.'], opts)).code).toBe(0);
    const byName = async (name: string) => (await agents()).find((a) => a.name === name)?.state;
    await waitFor(async () => ((await byName('upload-fix')) === 'blocked' ? true : undefined));
    await waitFor(async () => ((await byName('report-export')) === 'done' ? true : undefined));
  });

  it('ORCH_FAKE_SCENARIOS takes an inline scenario object for a session name', async () => {
    const dir = await makeRepo('acme-app');
    const inline = {
      steps: [{ at: 0, state: 'blocked', status: 'waiting', output: 'inline\r\n' }],
    };
    const opts = {
      cwd: dir,
      env: { ORCH_FAKE_SCENARIOS: JSON.stringify({ 'upload-fix': inline }) },
    };
    expect((await run(['--bg', '--name', 'upload-fix', 'Install.'], opts)).code).toBe(0);
    const state = async () => (await agents()).find((a) => a.name === 'upload-fix')?.state;
    await waitFor(async () => ((await state()) === 'blocked' ? true : undefined));
  });

  it('ORCH_FAKE_SCENARIOS that is not JSON fails with exit code 2', async () => {
    const dir = await makeRepo('acme-app');
    const res = await run(['--bg', '--name', 'upload-fix', 'Install.'], {
      cwd: dir,
      env: { ORCH_FAKE_SCENARIOS: '{not json' },
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('ORCH_FAKE_SCENARIOS is not JSON');
    expect(await agents()).toEqual([]);
  });

  it('--fake-release refuses missing or bad arguments', async () => {
    for (const args of [[], ['upload-fix'], ['../upload-fix', 'finish'], ['upload-fix', 'a/b']]) {
      const res = await run(['--fake-release', ...args]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('bad gate name');
    }
    await expect(fs.readdir(join(cfg, 'fake', 'gates'))).rejects.toThrow();
  });

  it('mid-turn: the turn waits for --fake-release, then finishes', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir, ['--name', 'upload-fix', 'Fix the upload.'], 'mid-turn');
    await waitFor(async () => ((await agents())[0]?.state === 'working' ? true : undefined));
    await new Promise((r) => setTimeout(r, 600));
    expect((await agents())[0]?.state).toBe('working');
    const res = await run(['--fake-release', 'upload-fix', 'finish']);
    expect(res.code).toBe(0);
    const done = await waitFor(async () => {
      const [e] = await agents();
      return e?.state === 'done' ? e : undefined;
    });
    expect(done.status).toBe('idle');
    const view = interactive(['attach', id]);
    await waitFor(() => view.output().includes('● Done.') || undefined);
    view.child.kill();
  });

  it('a tool call runs only when no PreToolUse hook denies it', async () => {
    const dir = await makeRepo('acme-app');
    const deny = await hookScript('deny', true);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [deny] }] },
          ],
        },
      }),
    );
    // pr-attempt calls `gh pr create` (denied here) and then `git push` through PowerShell.
    const id = await startBg(dir, ['--settings', settings, 'Open a pull request.'], 'pr-attempt');
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    const ran = (await fs.readFile(ranFile(join(cfg, 'fake'), id), 'utf8'))
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as { tool_name: string; tool_input: { command: string } });
    expect(ran.map((r) => r.tool_input.command)).toEqual(['git push -u origin HEAD']);
    expect(ran[0]?.tool_name).toBe('PowerShell');
  });

  it('waits for sync hooks but not for async hooks', async () => {
    const dir = await makeRepo('acme-app');
    const timeline = join(root, 'timeline.jsonl');
    const line = (name: string): string =>
      `appendFileSync(${JSON.stringify(timeline)}, JSON.stringify({ name: ${JSON.stringify(name)} }) + '\\n');`;
    const script = async (name: string, body: string[]): Promise<string> => {
      const file = join(root, `${name}.mjs`);
      await fs.writeFile(
        file,
        [
          "import { appendFileSync, readFileSync } from 'node:fs';",
          "process.stdin.on('data', () => {});",
          "process.stdin.on('end', () => {",
          ...body,
          '});',
        ].join('\n'),
      );
      return file;
    };
    // The sync hook finishes late; the fake must still wait for it before the prompt.
    const sync = await script('sync', [`  setTimeout(() => { ${line('sync')} }, 600);`]);
    // The async hook only finishes after the prompt hook ran. If the fake waited for it,
    // the prompt hook would never run and the test would time out (handshake, no timing margin).
    const asyncHook = await script('async', [
      '  const until = Date.now() + 20_000;',
      '  const poll = () => {',
      '    let text = "";',
      `    try { text = readFileSync(${JSON.stringify(timeline)}, 'utf8'); } catch {}`,
      `    if (text.includes('"prompt"')) { ${line('async')} return; }`,
      '    if (Date.now() < until) setTimeout(poll, 25);',
      '  };',
      '  poll();',
    ]);
    const prompt = await script('prompt', [`  ${line('prompt')}`]);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: 'command', command: NODE, args: [sync] },
                { type: 'command', command: NODE, args: [asyncHook], async: true },
              ],
            },
          ],
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: NODE, args: [prompt] }] }],
        },
      }),
    );
    await startBg(dir, ['--settings', settings, 'Export the report.']);
    const rows = await waitFor(async () => {
      try {
        const text = await fs.readFile(timeline, 'utf8');
        const parsed = text
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => JSON.parse(l) as { name: string });
        return parsed.length === 3 ? parsed : undefined;
      } catch {
        return undefined;
      }
    }, 15_000);
    expect(rows.map((r) => r.name)).toEqual(['sync', 'prompt', 'async']);
  });

  it('runs a group with a matcher on events without a match field', async () => {
    const dir = await makeRepo('acme-app');
    const record = await hookScript('record', false);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [record] }] },
          ],
          Stop: [{ matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [record] }] }],
        },
      }),
    );
    await startBg(dir, ['--settings', settings, 'Export the report.']);
    const rows = await waitFor(async () => {
      const r = await readJsonl('record');
      return r.length === 2 ? r : undefined;
    });
    expect(rows.map((r) => r.hook_event_name)).toEqual(['UserPromptSubmit', 'Stop']);
  });

  it('an empty typed line does not start a turn', async () => {
    const dir = await makeRepo('acme-app');
    const record = await hookScript('record', false);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }],
        },
      }),
    );
    const id = await startBg(dir, ['--settings', settings]);
    const view = interactive(['attach', id]);
    await waitFor(() => view.output().includes('╭─ fake prompt ─╮') || undefined);
    view.child.stdin.write('\n   \n');
    view.child.stdin.write('hello there\n');
    await waitFor(() => view.output().includes('fake reply: hello there') || undefined);
    expect(view.output()).not.toContain('fake reply: \r\n');
    expect((await readJsonl('record')).map((r) => r.prompt)).toEqual(['hello there']);
    view.child.kill();
  });

  it('--fake-cleanup removes only the fake state, not other files in the home', async () => {
    const home = join(root, 'acme-home');
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(join(home, 'keep.txt'), 'keep');
    const dir = await makeRepo('acme-app');
    const opts = { cwd: dir, env: { ORCH_FAKE_CLAUDE_HOME: home } };
    expect((await run(['--bg', 'Export the report.'], opts)).code).toBe(0);
    expect((await run(['--fake-cleanup'], opts)).code).toBe(0);
    expect(await fs.readFile(join(home, 'keep.txt'), 'utf8')).toBe('keep');
    await expect(fs.stat(join(home, 'sessions'))).rejects.toThrow();
  });

  it('--fake-cleanup removes the default home when only fake state is in it', async () => {
    const dir = await makeRepo('acme-app');
    expect((await run(['--bg', 'Export the report.'], { cwd: dir })).code).toBe(0);
    expect((await run(['--fake-cleanup'])).code).toBe(0);
    await expect(fs.stat(join(cfg, 'fake'))).rejects.toThrow();
  });
});

describe('fake claude M2 fixtures and scenarios', { timeout: 30_000 }, () => {
  async function replyHook(name: string, payload: unknown): Promise<string> {
    const file = join(root, `${name}.mjs`);
    const out = join(root, `${name}.jsonl`);
    const reply = payload === null ? '' : JSON.stringify(payload);
    await fs.writeFile(
      file,
      [
        "import { appendFileSync } from 'node:fs';",
        'let input = "";',
        "process.stdin.on('data', (d) => (input += d));",
        "process.stdin.on('end', () => {",
        `  appendFileSync(${JSON.stringify(out)}, input.replace(/^\\uFEFF/, '').trim() + '\\n');`,
        `  process.stdout.write(${JSON.stringify(reply)});`,
        '});',
      ].join('\n'),
    );
    return file;
  }

  async function readHookOut(id: string): Promise<Record<string, unknown>[]> {
    const text = await fs.readFile(hookOutFile(join(cfg, 'fake'), id), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  async function readRan(id: string): Promise<Record<string, unknown>[]> {
    const text = await fs.readFile(ranFile(join(cfg, 'fake'), id), 'utf8');
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it('loadFixture applies the BOM and CRLF variants', () => {
    const cwd = 'C:\\work\\acme-app';
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const plain = loadFixture('PermissionRequest.bash-print', { sessionId, cwd, variant: 'plain' });
    const bom = loadFixture('PermissionRequest.bash-print', { sessionId, cwd, variant: 'bom' });
    const crlf = loadFixture('PermissionRequest.bash-print', { sessionId, cwd, variant: 'crlf' });

    expect(plain.startsWith('\uFEFF')).toBe(false);
    expect(plain.includes('\r\n')).toBe(false);
    const parsed = JSON.parse(plain) as Record<string, unknown>;
    expect(parsed['session_id']).toBe(sessionId);
    expect(parsed['cwd']).toBe(cwd);
    expect(parsed['tool_name']).toBe('Bash');
    expect(parsed).not.toHaveProperty('tool_use_id');

    expect(bom.startsWith('\uFEFF')).toBe(true);
    expect(JSON.parse(bom.slice(1))).toEqual(parsed);

    expect(crlf.startsWith('\uFEFF')).toBe(false);
    expect(crlf.includes('\r\n')).toBe(true);
    expect(JSON.parse(crlf)).toEqual(parsed);

    const pre = loadFixture('PreToolUse.bash', {
      sessionId,
      cwd,
      toolUseId: 'toolu_99TEST',
      variant: 'plain',
    });
    expect((JSON.parse(pre) as Record<string, unknown>)['tool_use_id']).toBe('toolu_99TEST');

    const interactive = loadFixture('PermissionRequest.bash-interactive', {
      sessionId,
      cwd,
      variant: 'plain',
    });
    const parsedInteractive = JSON.parse(interactive) as Record<string, unknown>;
    expect(String(parsedInteractive['transcript_path'])).toContain(sessionId);
    expect(String(parsedInteractive['transcript_path'])).not.toContain(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(String(parsedInteractive['scratchpad_dir'])).toContain(sessionId);
    expect(String(parsedInteractive['scratchpad_dir'])).not.toContain(
      '11111111-1111-4111-8111-111111111111',
    );
  });

  it('stopping a session parked at blocked/waiting runs SessionEnd promptly', async () => {
    const dir = await makeRepo('acme-app');
    const sessionEnd = await replyHook('stop-end', null);
    const permHold = join(root, 'perm-hold.mjs');
    await fs.writeFile(permHold, 'process.stdin.resume(); setInterval(() => {}, 1000);');
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ hooks: [{ type: 'command', command: NODE, args: [permHold] }] }],
          SessionEnd: [{ hooks: [{ type: 'command', command: NODE, args: [sessionEnd] }] }],
        },
      }),
    );
    const id = await startBg(
      dir,
      ['--settings', settings, '--name', 'upload-fix', 'Run node.'],
      'permission',
    );
    await waitFor(async () => {
      const [entry] = await agents();
      return entry?.state === 'blocked' && entry.status === 'waiting' ? entry : undefined;
    });

    const startedStop = Date.now();
    const stopped = await run(['stop', id]);
    const elapsedMs = Date.now() - startedStop;
    expect(stopped.code).toBe(0);
    // Cooperative stop aborts the pending ask immediately instead of hitting STOP_TIMEOUT_MS (3s).
    expect(elapsedMs).toBeLessThan(2000);

    const ended = await readJsonl('stop-end');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.['hook_event_name']).toBe('SessionEnd');
  });

  it('a permission scenario waits at blocked/waiting until a terminal gate or an answer', async () => {
    const dir = await makeRepo('acme-app');
    const id = await startBg(dir, ['--name', 'upload-fix', 'Run node.'], 'permission');
    await waitFor(async () => {
      const [entry] = await agents();
      return entry?.state === 'blocked' && entry.status === 'waiting' ? entry : undefined;
    });
    await new Promise((r) => setTimeout(r, 300));
    const [still] = await agents();
    expect(still?.state).toBe('blocked');
    expect(still?.status).toBe('waiting');
    await expect(fs.stat(ranFile(join(cfg, 'fake'), id))).rejects.toThrow();

    expect((await run(['--fake-release', 'upload-fix', 'terminal-yes'])).code).toBe(0);
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    const ran = await readRan(id);
    expect(ran).toHaveLength(1);
    expect(JSON.stringify(ran[0])).toContain('K7_PERM');

    const deniedId = await startBg(dir, ['--name', 'report-export', 'Run node.'], 'permission');
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.id === deniedId);
      return entry?.state === 'blocked' && entry.status === 'waiting' ? entry : undefined;
    });
    expect((await run(['--fake-release', 'report-export', 'terminal-no'])).code).toBe(0);
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.id === deniedId);
      return entry?.state === 'done' ? entry : undefined;
    });
    await expect(fs.stat(ranFile(join(cfg, 'fake'), deniedId))).rejects.toThrow();
  });

  it('allow runs the tool call and records it', async () => {
    const dir = await makeRepo('acme-app');
    const hook = await replyHook('allow', {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ hooks: [{ type: 'command', command: NODE, args: [hook] }] }],
        },
      }),
    );
    const id = await startBg(
      dir,
      ['--settings', settings, '--name', 'upload-fix', 'Run node.'],
      'permission',
    );
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    const ran = await readRan(id);
    expect(ran).toHaveLength(1);
    expect(JSON.stringify(ran[0])).toContain('K7_PERM');
    const outs = await readHookOut(id);
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });
  });

  it('deny records the hook output with interrupt', async () => {
    const dir = await makeRepo('acme-app');
    const hook = await replyHook('deny-stop', {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Not now.', interrupt: true },
      },
    });
    const stopRecord = await replyHook('deny-stop-event', null);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ hooks: [{ type: 'command', command: NODE, args: [hook] }] }],
          Stop: [{ hooks: [{ type: 'command', command: NODE, args: [stopRecord] }] }],
        },
      }),
    );
    const id = await startBg(
      dir,
      ['--settings', settings, '--name', 'upload-fix', 'Run node.'],
      'permission',
    );
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    await expect(fs.stat(ranFile(join(cfg, 'fake'), id))).rejects.toThrow();
    const outs = await readHookOut(id);
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Not now.', interrupt: true },
      },
    });
    const stops = await readJsonl('deny-stop-event');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.['last_assistant_message']).toBe('');
    const sessionLog = await fs.readFile(logFile(join(cfg, 'fake'), id), 'utf8');
    expect(sessionLog).not.toContain('Done.');
  });

  it('the debug file holds what a hook wrote to stderr', async () => {
    const dir = await makeRepo('acme-app');
    const script = join(root, 'noisy-hook.mjs');
    await fs.writeFile(
      script,
      "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('hook said hi'); });",
    );
    const settings = join(root, 'noisy-settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [script] }] },
          ],
        },
      }),
    );
    const debugFile = join(root, 'stderr-debug.log');
    await startBg(
      dir,
      ['--settings', settings, '--debug-file', debugFile, '--name', 'upload-fix', 'Force push.'],
      'danger',
    );
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    expect(await fs.readFile(debugFile, 'utf8')).toContain('hook stderr: hook said hi');
  });

  it('the debug file holds what the status line printed', async () => {
    const dir = await makeRepo('acme-app');
    const script = join(root, 'status-line.mjs');
    await fs.writeFile(script, "process.stdout.write('ctx 12 percent');");
    const settings = join(root, 'status-settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({ statusLine: { type: 'command', command: `"${NODE}" "${script}"` } }),
    );
    const debugFile = join(root, 'status-debug.log');
    const inline = {
      // `done` comes in a later step: the steps run in order, so the status line has printed.
      steps: [
        { at: 0, statusline: { contextPct: 12 } },
        { at: 50, state: 'done', status: 'idle' },
      ],
    };
    const started = await run(
      ['--bg', '--settings', settings, '--debug-file', debugFile, '--name', 'upload-fix', 'Go.'],
      { cwd: dir, env: { ORCH_FAKE_SCENARIOS: JSON.stringify({ 'upload-fix': inline }) } },
    );
    expect(started.code).toBe(0);
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    expect(await fs.readFile(debugFile, 'utf8')).toContain('statusline output: ctx 12 percent');
  });

  it('--plugin-dir and --debug-file are accepted', async () => {
    const dir = await makeRepo('acme-app');
    const guardDir = join(root, 'orchtopus-guard');
    await fs.mkdir(join(guardDir, '.claude-plugin'), { recursive: true });
    await fs.writeFile(
      join(guardDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'orchtopus-guard', version: '1.0.0' }),
    );
    // Folder basename differs from plugin.json name so we verify plugin.json takes precedence.
    const otherModDir = join(root, 'custom-dir-name');
    await fs.mkdir(join(otherModDir, '.claude-plugin'), { recursive: true });
    await fs.writeFile(
      join(otherModDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'extra-mod', version: '1.0.0' }),
    );
    const debugFile = join(root, 'debug.log');
    const allow = await replyHook('pre-allow', {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    });
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [allow] }] },
          ],
        },
      }),
    );
    const id = await startBg(
      dir,
      [
        '--settings',
        settings,
        '--plugin-dir',
        guardDir,
        '--plugin-dir',
        otherModDir,
        '--debug-file',
        debugFile,
        '--name',
        'upload-fix',
        'Force push.',
      ],
      'danger',
    );
    await waitFor(async () => ((await agents())[0]?.state === 'done' ? true : undefined));
    const logText = await fs.readFile(debugFile, 'utf8');
    expect(logText).toContain(
      'hooks module orchtopus-guard@inline, extra-mod@inline tool.call settled',
    );
    expect(checkChain(logText)).toEqual({ aheadOfGuard: [], linesSeen: 1 });
    expect(logText).toContain('git push --force origin upload-fix');
    // What the hook printed is in the debug file, as in Claude Code.
    expect(logText).toContain('hook output: {"hookSpecificOutput"');
    const ran = await readRan(id);
    expect(ran.map((r) => (r['tool_input'] as Record<string, unknown>)['command'])).toEqual([
      'git push --force origin upload-fix',
    ]);

    const aheadDebugFile = join(root, 'ahead-debug.log');
    await startBg(
      dir,
      [
        '--settings',
        settings,
        '--plugin-dir',
        otherModDir,
        '--plugin-dir',
        guardDir,
        '--debug-file',
        aheadDebugFile,
        '--name',
        'docs-site',
        'Force push again.',
      ],
      'danger',
    );
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'docs-site');
      return entry?.state === 'done' ? entry : undefined;
    });
    const aheadLog = await fs.readFile(aheadDebugFile, 'utf8');
    expect(aheadLog).toContain(
      'hooks module extra-mod@inline, orchtopus-guard@inline tool.call settled',
    );
    expect(checkChain(aheadLog)).toEqual({ aheadOfGuard: ['extra-mod@inline'], linesSeen: 1 });
  });

  it('question, danger, auto-block, auto-paused and text-question scenarios play their hooks and states', async () => {
    const dir = await makeRepo('acme-app');
    const record = await replyHook('all', null);
    const settings = join(root, 'settings.json');
    await fs.writeFile(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }],
          PreToolUse: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }],
          PermissionDenied: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }],
          Stop: [{ hooks: [{ type: 'command', command: NODE, args: [record] }] }],
        },
      }),
    );

    // question
    await startBg(dir, ['--settings', settings, '--name', 'report-export', 'Ask.'], 'question');
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'report-export');
      return entry?.state === 'blocked' && entry.status === 'waiting' ? entry : undefined;
    });
    expect((await run(['--fake-release', 'report-export', 'terminal-yes'])).code).toBe(0);
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'report-export');
      return entry?.state === 'done' ? entry : undefined;
    });

    // auto-block
    await startBg(dir, ['--settings', settings, '--name', 'image-resize', 'Upload.'], 'auto-block');
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'image-resize');
      return entry?.state === 'done' ? entry : undefined;
    });

    // auto-paused (three PermissionDenied in a row)
    await startBg(dir, ['--settings', settings, '--name', 'i18n-de', 'Upload 3.'], 'auto-paused');
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'i18n-de');
      return entry?.state === 'done' ? entry : undefined;
    });

    // text-question (Stop then blocked / idle)
    await startBg(
      dir,
      ['--settings', settings, '--name', 'docs-site', 'Question.'],
      'text-question',
    );
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.name === 'docs-site');
      return entry?.state === 'blocked' && entry.status === 'idle' ? entry : undefined;
    });

    const recorded = await readJsonl('all');
    const qHook = recorded.find(
      (r) => r['tool_name'] === 'AskUserQuestion' && r['hook_event_name'] === 'PermissionRequest',
    );
    expect(qHook).toBeDefined();
    const denied = recorded.filter((r) => r['hook_event_name'] === 'PermissionDenied');
    expect(denied).toHaveLength(4);
    expect(new Set(denied.map((d) => d['tool_use_id'])).size).toBe(4);
    const tqStop = recorded.find(
      (r) =>
        r['hook_event_name'] === 'Stop' &&
        typeof r['last_assistant_message'] === 'string' &&
        r['last_assistant_message'].includes('?'),
    );
    expect(tqStop).toBeDefined();

    // danger denied by PreToolUse hook does not run the command and records hookout
    const dangerDeny = await replyHook('danger-deny', {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Parked for user.',
      },
    });
    const dangerSettings = join(root, 'danger-settings.json');
    await fs.writeFile(
      dangerSettings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: NODE, args: [dangerDeny] }] },
          ],
        },
      }),
    );
    const dangerId = await startBg(
      dir,
      ['--settings', dangerSettings, '--name', 'changelog', 'Push force.'],
      'danger',
    );
    await waitFor(async () => {
      const entry = (await agents()).find((a) => a.id === dangerId);
      return entry?.state === 'done' ? entry : undefined;
    });
    await expect(fs.stat(ranFile(join(cfg, 'fake'), dangerId))).rejects.toThrow();
    const dangerOut = await readHookOut(dangerId);
    expect(dangerOut[0]).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Parked for user.',
      },
    });
  });
});
