import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHookRoutes } from '../main/api/routes/hooks';
import { startTestApi } from '../main/api/testing';
import { openStore } from '../main/store/event-log';
import { makeTempDir } from '../main/store/testing';
import { hashToolInput, sha256Hex } from '../shared/hash';
import { parseEnvelope } from '../shared/hook-envelope';
import { PR_BLOCK_REASON } from '../shared/pr-block';
import {
  httpPost,
  isProcessAlive,
  POST_TIMEOUT_MS,
  BLOCK_EXIT,
  runHelper,
  runMain,
  type HelperIo,
  type PostFn,
} from './index';
import { fixture, fixtureText, makeRig, passAll, SESSION, type Rig } from './testing/rig';

// Wraps request() so a test can see the options httpPost passes; the real call still runs.
vi.mock('node:http', async (importOriginal) => {
  const http = await importOriginal<typeof import('node:http')>();
  return { ...http, request: vi.fn(http.request) };
});

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  vi.useRealTimers();
  rig.remove();
});

/** Pid of a process that has exited. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
  return child.pid;
}

const preToolUse = JSON.stringify({
  session_id: 'c0ffee00-0000-4000-8000-000000000001',
  cwd: 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix',
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  permission_mode: 'default',
  prompt: 'secret prompt text',
  tool_input: { command: 'echo secret-command' },
  transcript_path: 'C:\\transcripts\\x.jsonl',
});

function run(argv: string[], stdin: string, overrides: Partial<HelperIo> = {}) {
  return runHelper(rig.io(argv, stdin, overrides));
}

function events() {
  return rig.app.requestsTo('/v1/hooks/events');
}

function postedBody(index = 0): Record<string, unknown> {
  return events()[index]?.body as Record<string, unknown>;
}

describe('runHelper state', () => {
  it('posts the envelope with the per-session hook token after a verified hello', async () => {
    const result = await run(['state'], preToolUse);
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests.map((r) => r.path)).toEqual(['/v1/hello', '/v1/hooks/events']);
    expect(rig.app.requests[0]?.token).toBeNull();
    expect(events()[0]?.token).toBe(rig.app.token);
    const envelope = parseEnvelope(postedBody());
    expect(envelope).toMatchObject({
      v: 1,
      at: rig.clock.now().toISOString(),
      mode: 'hook',
      hook: 'PreToolUse',
      sessionId: 'c0ffee00-0000-4000-8000-000000000001',
      cwd: 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix',
      fields: { tool_name: 'Bash', permission_mode: 'default' },
    });
    expect(envelope?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rig.spoolLines()).toEqual([]);
  });

  it('state posts only after a verified hello', async () => {
    rig.app.helloBroken = true;
    await run(['state'], preToolUse);
    expect(rig.app.tokenRequests()).toEqual([]);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('keeps only the listed fields', async () => {
    await run(['state'], preToolUse);
    const body = JSON.stringify(postedBody());
    expect(body).not.toContain('secret prompt text');
    expect(body).not.toContain('secret-command');
    expect(body).not.toContain('transcripts');
    expect(Object.keys(postedBody()['fields'] as object).sort()).toEqual([
      'input_hash',
      'permission_mode',
      'tool_name',
    ]);
  });

  it('UserPromptSubmit sends prompt_sha256 and never the prompt', async () => {
    const stdin = fixtureText('UserPromptSubmit.prompt');
    const prompt = (JSON.parse(stdin) as { prompt: string }).prompt;
    await run(['state'], stdin);
    const fields = postedBody()['fields'] as Record<string, unknown>;
    expect(fields['prompt_sha256']).toBe(sha256Hex(prompt));
    expect(JSON.stringify(postedBody())).not.toContain('K7_PERM');
  });

  it.each(['PreToolUse.bash', 'PostToolUse.bash', 'PreToolUse.bash-timeout'])(
    'PreToolUse and PostToolUse send input_hash and never tool_input (%s)',
    async (name) => {
      const stdin = fixtureText(name);
      const input = JSON.parse(stdin) as { tool_input: { timeout?: number } };
      await run(['state'], stdin);
      const fields = postedBody()['fields'] as Record<string, unknown>;
      expect(fields['input_hash']).toBe(hashToolInput('Bash', input.tool_input));
      expect(fields['tool_use_id']).toBe('toolu_01DEMO00000000000001');
      expect(fields['tool_timeout_ms']).toBe(input.tool_input.timeout);
      expect(JSON.stringify(postedBody())).not.toContain('tool_input');
      expect(JSON.stringify(postedBody())).not.toContain('K7_OK');
    },
  );

  it('a shell call without a command is sent without input_hash', async () => {
    await run(['state'], fixture('PreToolUse.bash', { tool_input: { description: 'x' } }));
    expect(postedBody()['fields']).not.toHaveProperty('input_hash');
  });

  it('a spooled Stop envelope holds no last_assistant_message; the live body does', async () => {
    const stdin = fixtureText('Stop.background-task-running');
    await run(['state'], stdin);
    const live = postedBody()['fields'] as Record<string, unknown>;
    expect(live['last_assistant_message']).toBe('DONE');
    expect(live['background_running']).toBe(1);

    rig.app.down = true;
    await run(['state'], stdin);
    const lines = rig.spoolLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('last_assistant_message');
    expect(parseEnvelope(JSON.parse(lines[0] ?? 'null'))?.fields).toMatchObject({
      stop_hook_active: false,
      background_running: 1,
    });
  });

  it('reads stdin with a BOM or CRLF', async () => {
    await run(['state'], fixtureText('SessionStart.print.bom'));
    await run(['state'], fixtureText('SessionStart.print.crlf'));
    expect(events().map((e) => parseEnvelope(e.body)?.hook)).toEqual([
      'SessionStart',
      'SessionStart',
    ]);
  });

  it('spools when api.json is missing', async () => {
    rmSync(rig.app.paths.apiFile);
    const result = await run(['state'], preToolUse);
    expect(result.exitCode).toBe(0);
    expect(rig.app.requests).toEqual([]);
    expect(parseEnvelope(JSON.parse(rig.spoolLines()[0] ?? 'null'))?.hook).toBe('PreToolUse');
  });

  it('spools without sending the token when the app in api.json is gone', async () => {
    rig.app.writeFiles({ pid: exitedPid() });
    await run(['state'], preToolUse);
    expect(rig.app.tokenRequests()).toEqual([]);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('spools when api.json has no pid', async () => {
    writeFileSync(rig.app.paths.apiFile, JSON.stringify({ port: 4321 }));
    await run(['state'], preToolUse);
    expect(rig.app.requests).toEqual([]);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('spools when the token file is missing', async () => {
    rmSync(`${rig.app.paths.secretDir}\\hook-${SESSION}`);
    await run(['state'], preToolUse);
    expect(rig.app.tokenRequests()).toEqual([]);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('spools when ORCHTOPUS_SESSION is missing', async () => {
    rig.env['ORCHTOPUS_SESSION'] = undefined;
    await run(['state'], preToolUse);
    expect(rig.app.requests).toEqual([]);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('does nothing without ORCHTOPUS_STATE', async () => {
    rig.env['ORCHTOPUS_STATE'] = undefined;
    await expect(run(['state'], preToolUse)).resolves.toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests).toEqual([]);
    expect(rig.spoolLines()).toEqual([]);
  });

  it('spools the envelope when the API answers 500', async () => {
    const post: PostFn = (url, token, body, timeoutMs) =>
      url.endsWith('/v1/hooks/events')
        ? Promise.resolve({ status: 500, body: '' })
        : rig.app.post(url, token, body, timeoutMs);
    await run(['state'], preToolUse, { post });
    const lines = rig.spoolLines();
    expect(lines).toHaveLength(1);
    expect(parseEnvelope(JSON.parse(lines[0] ?? 'null'))?.hook).toBe('PreToolUse');
  });

  /** A post that answers the hook events route with this status; other routes go to the app. */
  function eventsAnswer(status: number): PostFn {
    return (url, token, body, timeoutMs) =>
      url.endsWith('/v1/hooks/events')
        ? Promise.resolve({ status, body: '{"error":"refused"}' })
        : rig.app.post(url, token, body, timeoutMs);
  }

  it.each([401, 403])(
    'never spools an envelope the app refused with %i, and says so on stderr',
    async (status) => {
      const result = await run(['state'], preToolUse, { post: eventsAnswer(status) });
      expect(rig.spoolLines()).toEqual([]);
      expect(result).toEqual({
        exitCode: 0,
        stdout: '',
        stderr: `Orchtopus did not record this hook event: the app refused it (HTTP ${String(status)}).`,
      });
      expect(result.stderr).not.toContain('secret');
      expect(result.stderr).not.toContain(rig.app.token);
    },
  );

  it('never spools a status line envelope the app refused with 403', async () => {
    const result = await run(['statusline'], JSON.stringify({ session_id: 'c0ffee00' }), {
      post: eventsAnswer(403),
    });
    expect(result.stdout).toBe('ctx unknown');
    expect(rig.spoolLines()).toEqual([]);
  });

  it.each([422, 400, 404])(
    'does not spool an envelope the app answered with %i',
    async (status) => {
      const result = await run(['state'], preToolUse, { post: eventsAnswer(status) });
      expect(result.exitCode).toBe(0);
      expect(rig.spoolLines()).toEqual([]);
    },
  );

  it.each([500, 502, 503])('spools the envelope once when the app answers %i', async (status) => {
    const result = await run(['state'], preToolUse, { post: eventsAnswer(status) });
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('spools when post rejects', async () => {
    await run(['state'], preToolUse, { post: () => Promise.reject(new Error('ECONNREFUSED')) });
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('spools after the 500 ms timeout', async () => {
    vi.useFakeTimers();
    const pending = run(['state'], preToolUse, { post: () => new Promise(() => undefined) });
    await vi.advanceTimersByTimeAsync(POST_TIMEOUT_MS - 1);
    expect(rig.spoolLines()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('state mode exits 0 on malformed stdin', async () => {
    for (const stdin of ['', '{not json', '[]', 'null', '"text"']) {
      await expect(run(['state'], stdin)).resolves.toEqual({ exitCode: 0, stdout: '' });
    }
    expect(rig.app.requests).toEqual([]);
    expect(rig.spoolLines()).toEqual([]);
  });

  it('state mode exits 0 when the spool cannot be written', async () => {
    rig.app.down = true;
    // A file where the spool folder should be makes the append throw.
    writeFileSync(rig.app.paths.spoolDir, 'not a folder');
    await expect(run(['state'], preToolUse)).resolves.toEqual({ exitCode: 0, stdout: '' });
  });

  it('exits 0 for an unknown mode without sending', async () => {
    await expect(run(['other'], preToolUse)).resolves.toEqual({ exitCode: 0, stdout: '' });
    await expect(run([], preToolUse)).resolves.toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests).toEqual([]);
  });

  it('state mode never calls io.write', async () => {
    const write = vi.fn();
    await expect(run(['state'], preToolUse, { write })).resolves.toEqual({
      exitCode: 0,
      stdout: '',
    });
    expect(write).not.toHaveBeenCalled();
  });
});

describe('runHelper statusline', () => {
  const input = {
    session_id: 'c0ffee00-0000-4000-8000-000000000001',
    cwd: 'C:\\repos\\acme-app',
    model: { id: 'claude-opus-5-5', display_name: 'Opus' },
    context_window: { used_percentage: 18.4 },
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: 1764237600 },
      seven_day: { used_percentage: 7, resets_at: 1764720000 },
    },
  };

  it('statusline prints ctx 18 % and ctx unknown for null', async () => {
    const first = await run(['statusline'], JSON.stringify(input));
    expect(first).toEqual({ exitCode: 0, stdout: 'ctx 18 %' });
    expect(parseEnvelope(postedBody())).toMatchObject({
      mode: 'statusline',
      hook: 'statusline',
      fields: {
        contextPct: 18.4,
        fiveHourPct: 42,
        fiveHourResetsAt: 1764237600,
        sevenDayPct: 7,
        sevenDayResetsAt: 1764720000,
        model: 'claude-opus-5-5',
      },
    });
    const second = await run(
      ['statusline'],
      JSON.stringify({
        ...input,
        context_window: { used_percentage: null },
        rate_limits: undefined,
      }),
    );
    expect(second).toEqual({ exitCode: 0, stdout: 'ctx unknown' });
    expect(parseEnvelope(postedBody(1))?.fields).toEqual({
      contextPct: null,
      model: 'claude-opus-5-5',
    });
    const malformed = await run(['statusline'], '{oops');
    expect(malformed).toEqual({ exitCode: 0, stdout: 'ctx unknown' });
    expect(events()).toHaveLength(2);
  });

  it('statusline writes the status text through io.write before sending', async () => {
    const order: string[] = [];
    const hangingGet: HelperIo['get'] = () => {
      order.push('hello');
      return new Promise(() => undefined);
    };
    vi.useFakeTimers();
    const result = run(
      ['statusline'],
      JSON.stringify({ session_id: 'c0ffee00', context_window: { used_percentage: 18 } }),
      {
        get: hangingGet,
        write: (text) => {
          order.push(`write ${text}`);
        },
      },
    );
    await vi.advanceTimersByTimeAsync(POST_TIMEOUT_MS);
    await expect(result).resolves.toEqual({ exitCode: 0, stdout: '' });
    expect(order).toEqual(['write ctx 18 %', 'hello']);
  });
});

describe('runHelper pr-block', () => {
  function shellCall(command: unknown): string {
    return JSON.stringify({
      session_id: 'c0ffee00-0000-4000-8000-000000000001',
      cwd: 'C:\\repos\\acme-app\\.claude\\worktrees\\upload-fix',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      permission_mode: 'auto',
      tool_input: { command, description: 'secret description' },
    });
  }

  it('pr-block denies gh pr create with PR_BLOCK_REASON', async () => {
    const result = await run(['pr-block'], shellCall('gh pr create --draft'));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: PR_BLOCK_REASON,
      },
    });
  });

  it('pr-block spools a hook.received envelope with the blocked kind', async () => {
    await run(['pr-block'], shellCall('glab mr merge 3'));
    const lines = rig.spoolLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('glab mr merge');
    expect(lines[0]).not.toContain('secret description');
    expect(parseEnvelope(JSON.parse(lines[0] ?? 'null'))).toMatchObject({
      mode: 'hook',
      hook: 'PreToolUse',
      sessionId: 'c0ffee00-0000-4000-8000-000000000001',
      fields: { tool_name: 'Bash', blocked: 'glab-mr-merge' },
    });
  });

  it('pr-block allows git push with empty stdout', async () => {
    const result = await run(['pr-block'], shellCall('git push -u origin upload-fix'));
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.spoolLines()).toHaveLength(0);
  });

  it('pr-block exits non-zero on unreadable stdin', async () => {
    for (const stdin of ['', '{not json', '[]', 'null', shellCall(42), shellCall(undefined)]) {
      const result = await run(['pr-block'], stdin);
      expect(result.exitCode, stdin).toBe(BLOCK_EXIT);
      expect(result.stdout).toBe('');
    }
  });

  it('pr-block still denies when the spool cannot be written', async () => {
    writeFileSync(rig.app.paths.spoolDir, 'not a folder');
    const result = await run(['pr-block'], shellCall('gh pr merge 12'));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
  });

  it('pr-block never calls the app', async () => {
    await run(['pr-block'], shellCall('gh pr create'));
    await run(['pr-block'], shellCall('git status'));
    await run(['pr-block'], '{oops');
    expect(rig.app.requests).toEqual([]);
  });
});

describe('runMain', () => {
  // K8: without process.exit the PowerShell path takes 1.0 to 1.2 s instead of 0.15 s.
  it.each([
    ['state', fixtureText('Stop.final'), 0],
    ['statusline', '{}', 0],
    ['pr-block', '{oops', BLOCK_EXIT],
    ['ask', fixtureText('PermissionRequest.bash-interactive'), 0],
    ['check', fixtureText('PreToolUse.bash'), 0],
    ['check', '{oops', 2],
    ['skill-check', fixtureText('PreSkillShellCommand.skill-bash-first'), 0],
    ['verify', '[]', 0],
    ['classify', '{}', 0],
    ['other', '', 0],
  ])(
    'every mode ends with process.exit(code) right after its output is flushed (%s)',
    async (mode, stdin, code) => {
      rig.app.decide(() => ({ status: 'closed' }));
      const order: string[] = [];
      await runMain(rig.io([mode], stdin, { classify: () => Promise.resolve(passAll) }), {
        stdout: (_text, flushed) => {
          order.push('stdout');
          setTimeout(() => {
            order.push('stdout flushed');
            flushed();
          }, 5);
        },
        stderr: (_text, flushed) => {
          order.push('stderr');
          // stderr flushes later than stdout: exit must still wait for it (S5).
          setTimeout(() => {
            order.push('stderr flushed');
            flushed();
          }, 15);
        },
        exit: (exitCode) => {
          order.push(`exit ${String(exitCode)}`);
        },
      });
      expect(order.at(-1)).toBe(`exit ${String(code)}`);
      expect(order.filter((o) => o.startsWith('exit'))).toHaveLength(1);
      const exitAt = order.length - 1;
      expect(order.indexOf('stdout flushed')).toBeLessThan(exitAt);
      if (order.includes('stderr')) expect(order.indexOf('stderr flushed')).toBe(exitAt - 1);
      else expect(order.at(-2)).toBe('stdout flushed');
    },
  );
});

describe('runMain fail closed', () => {
  it.each([
    ['check', fixtureText('PreToolUse.bash'), 2],
    ['skill-check', fixtureText('PreSkillShellCommand.skill-bash-first'), 2],
    ['ask', fixtureText('PermissionRequest.bash-interactive'), 0],
  ])('%s: an output sink that fails exits with the fail-closed code', async (mode, stdin, code) => {
    rig.app.decide(() => ({ status: 'closed' }));
    const exits: number[] = [];
    await runMain(rig.io([mode], stdin, { classify: () => Promise.resolve(passAll) }), {
      stdout: () => {
        throw new Error('stdout closed');
      },
      stderr: () => {
        throw new Error('stderr closed');
      },
      exit: (exitCode) => {
        exits.push(exitCode);
      },
    });
    expect(exits).toEqual([code]);
  });
});

describe('runHelper fallback', () => {
  it('a blocking mode that fails inside the helper exits 2 with the fixed message', async () => {
    let calls = 0;
    // The first now() is the start time; the second, for the spooled envelope, throws.
    const now = () => {
      calls += 1;
      if (calls > 1) throw new Error('clock failed');
      return rig.clock.now();
    };
    const result = await run(
      ['pr-block'],
      JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: { command: 'gh pr create' } }),
      { now },
    );
    expect(result).toEqual({ exitCode: 2, stdout: '', stderr: 'Orchtopus hook check failed.' });
  });

  it('a non-blocking mode that fails exits 0 with no output', async () => {
    const result = await run(['ask'], fixtureText('PermissionRequest.bash-interactive'), {
      now: () => {
        throw new Error('clock failed');
      },
    });
    expect(result).toEqual({ exitCode: 0, stdout: '' });
  });
});

describe('isProcessAlive', () => {
  it('is true for this process and false for one that exited', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(exitedPid())).toBe(false);
  });
});

describe('httpPost', () => {
  it('gets 202 from the hook route and 401 with a wrong token', async () => {
    const dir = makeTempDir();
    const store = openStore(dir.file('state.db'));
    const api = await startTestApi({ routes: createHookRoutes({ store, audit: () => undefined }) });
    try {
      const url = api.url('/v1/hooks/events');
      const body = JSON.stringify({
        v: 1,
        id: randomUUID(),
        at: new Date().toISOString(),
        mode: 'hook',
        hook: 'Stop',
        sessionId: null,
        cwd: null,
        fields: {},
      });
      const hookToken = await api.hookTokens.issue('upload-fix');
      const ok = await httpPost(url, hookToken, body, POST_TIMEOUT_MS);
      expect(ok.status).toBe(202);
      const refused = await httpPost(url, 'b'.repeat(64), body, POST_TIMEOUT_MS);
      expect(refused.status).toBe(401);
    } finally {
      await api.stop();
      store.close();
      dir.remove();
    }
  });

  it('never uses the global agent, so NODE_USE_ENV_PROXY cannot route the token to a proxy', async () => {
    vi.mocked(request).mockClear();
    // Port 9 on 127.0.0.1 refuses the connection; only the request options matter here.
    await expect(
      httpPost('http://127.0.0.1:9/v1/hooks/events', 'a'.repeat(64), '{}', 500),
    ).rejects.toThrow();
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(request).mock.calls[0]?.[1]).toMatchObject({ agent: false });
  });
});
