import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCaseRequest } from '../../shared/api-types';
import type { Classify, ClassifyInput } from '../../shared/cases';
import { generateDecisionKeys } from '../../shared/decision-signing';
import { hashToolInput } from '../../shared/hash';
import { PARK_REASON } from '../../shared/park-record';
import { parseEnvelope } from '../../shared/hook-envelope';
import { PR_BLOCK_REASON } from '../../shared/pr-block';
import { redact } from '../../shared/redact';
import { runHelper } from '../index';
import type { HelperIo } from '../io';
import {
  bashCall,
  fixture,
  fixtureText,
  holdAll,
  makeRig,
  passAll,
  SESSION,
  type Rig,
} from '../testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

const ALLOW = {
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
};

function deny(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function check(stdin: string, overrides: Partial<HelperIo> = {}) {
  return runHelper(rig.io(['check'], stdin, overrides));
}

function openRequests(): OpenCaseRequest[] {
  return rig.app.requestsTo('/v1/cases').map((r) => r.body as OpenCaseRequest);
}

const DANGER = 'git push --force origin main';

describe('check', () => {
  it('gh pr create is denied locally without any app call', async () => {
    const classify = vi.fn(() => Promise.resolve(holdAll));
    const result = await check(bashCall('gh pr create --fill'), { classify });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(deny(PR_BLOCK_REASON));
    expect(rig.app.requests).toEqual([]);
    expect(classify).not.toHaveBeenCalled();
    const lines = rig.spoolLines();
    expect(lines).toHaveLength(1);
    expect(parseEnvelope(JSON.parse(lines[0] ?? 'null'))?.fields['blocked']).toBe('gh-pr-create');
    expect(lines[0]).not.toContain('gh pr create');
  });

  it('a pass verdict prints nothing and makes no app call', async () => {
    const result = await check(bashCall('npm test'), { classify: () => Promise.resolve(passAll) });
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests).toEqual([]);
  });

  it('a hard-block verdict denies with its reason and makes no app call', async () => {
    const hardBlock: Classify = () =>
      Promise.resolve({ kind: 'hard-block', ruleId: 'demo-hard', reason: 'Push your branch.' });
    const result = await check(bashCall(DANGER), { classify: () => Promise.resolve(hardBlock) });
    expect(JSON.parse(result.stdout)).toEqual(deny('Push your branch.'));
    expect(rig.app.requests).toEqual([]);
  });

  it.each(['PreToolUse.bash', 'PreToolUse.bash.bom', 'PreToolUse.bash.crlf'])(
    'a hold verdict with a verified allow prints permissionDecision allow (%s)',
    async (name) => {
      rig.app.answerWith('allow', ALLOW, 50_000);
      const result = await check(fixtureText(name));
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(ALLOW);
    },
  );

  it('the open request carries the PreToolUse tool_use_id, the tool input and inputHash from hashToolInput', async () => {
    rig.app.answerWith('allow', ALLOW);
    const token = `ghp_${randomBytes(18).toString('hex')}`;
    const command = `GH_TOKEN=${token} ${DANGER}`;
    const toolInput = { command, description: 'demo step', timeout: 60_000 };
    await check(bashCall(command, { timeout: 60_000 }));
    const open = openRequests()[0];
    expect(open).toMatchObject({
      v: 1,
      kind: 'danger',
      sessionId: SESSION,
      via: 'helper',
      toolUseId: 'toolu_01DEMO00000000000001',
      tool: 'Bash',
      input: toolInput,
      inputHash: hashToolInput('Bash', toolInput),
      cwd: 'C:\\work\\acme-app',
      commandFull: command,
      commandRedacted: redact(command),
      description: 'demo step',
      ruleIds: ['demo-rule'],
      permissionSuggestions: [],
      questions: null,
      lookupOnly: false,
      deadlineAt: new Date(rig.clock.startMs + 570_000).toISOString(),
    });
    expect(open?.commandRedacted).not.toContain(token);
  });

  const foreignKey = generateDecisionKeys().privateKey;
  // A rejected answer is retried until the deadline; it comes late so the retries stay few.
  const LATE = 560_000;
  const noRelease: [string, (r: Rig) => void, Partial<HelperIo>][] = [
    [
      'closed',
      (r) => {
        r.app.decide(() => ({ status: 'closed' }), 10_000);
      },
      {},
    ],
    ['409', (r) => (r.app.onOpen = () => ({ status: 409, body: '{"error":"Conflict"}' })), {}],
    [
      'expired',
      (r) => {
        r.app.answerWith('allow', ALLOW, LATE, { expiresAt: '2026-01-01T00:00:00.000Z' });
      },
      {},
    ],
    [
      'bad signature',
      (r) => {
        r.app.answerWith('allow', ALLOW, LATE, {}, foreignKey);
      },
      {},
    ],
    [
      'a thrown error',
      (r) => (r.app.notReadyUntilMs = 10_000),
      { sleep: () => Promise.reject(new Error('demo failure')) },
    ],
  ];

  it.each(noRelease)('%s prints deny with PARK_REASON', async (_name, arrange, overrides) => {
    arrange(rig);
    const result = await check(bashCall(DANGER), overrides);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
  });

  it.each([
    ['deny', deny('Use a pull request instead.'), 'Use a pull request instead.'],
    ['park', {}, PARK_REASON],
    ['closed', {}, PARK_REASON],
  ] as const)(
    'a verified signed %s body prints deny, never allow',
    async (outcome, hookOutput, reason) => {
      rig.app.answerWith(outcome, hookOutput);
      const result = await check(bashCall(DANGER));
      expect(JSON.parse(result.stdout)).toEqual(deny(reason));
      expect(result.stdout).not.toContain('"allow"');
      expect(rig.parked()).toEqual([]);
    },
  );

  it.each([
    ['a number', 42],
    ['an object', { text: 'no' }],
    ['an empty string', '   '],
    ['missing', undefined],
  ])('a verified deny whose reason is %s prints deny with PARK_REASON', async (_n, reason) => {
    rig.app.answerWith('deny', {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    });
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
  });

  it('a verified deny note is capped at 2,000 characters', async () => {
    rig.app.answerWith('deny', deny('n'.repeat(5_000)));
    const result = await check(bashCall(DANGER));
    const reason = (JSON.parse(result.stdout) as ReturnType<typeof deny>).hookSpecificOutput
      .permissionDecisionReason;
    expect(reason).toHaveLength(2_000);
    expect(reason.endsWith(' [truncated]')).toBe(true);
  });

  it('a verified allow on the open request prints allow and never polls', async () => {
    rig.app.onOpen = (req, app) => ({
      status: 200,
      body: JSON.stringify({
        status: 'answered',
        caseId: 'case-9',
        signed: app.signAnswer({ id: 'case-9', request: req }, 'allow', ALLOW),
      }),
    });
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(ALLOW);
    expect(rig.app.requestsTo(/\/answer$/)).toEqual([]);
  });

  it(
    'an allow signed with a foreign key on the open request is never accepted: deny at 570 s',
    { timeout: 90_000 },
    async () => {
      rig.app.onOpen = (req, app) => ({
        status: 200,
        body: JSON.stringify({
          status: 'answered',
          caseId: 'case-9',
          signed: app.signAnswer({ id: 'case-9', request: req }, 'allow', ALLOW, {}, foreignKey),
        }),
      });
      const result = await check(bashCall(DANGER));
      expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
      expect(rig.clock.elapsedMs()).toBe(570_000);
      expect(rig.parked()).toMatchObject([{ reason: 'deadline' }]);
    },
  );

  it.each([409, 403, 422])('a %i on the poll prints deny with PARK_REASON', async (status) => {
    const result = await check(bashCall(DANGER), {
      get: (url, token, timeoutMs) =>
        url.includes('/answer')
          ? Promise.resolve({ status, body: '{}' })
          : rig.app.get(url, token, timeoutMs),
    });
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.clock.elapsedMs()).toBe(0);
  });

  it('a 401 on the first open request denies at once and parks as app-unreachable', async () => {
    rig.app.token = randomBytes(32).toString('hex');
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.clock.elapsedMs()).toBe(0);
    expect(rig.parked()).toMatchObject([{ reason: 'app-unreachable', source: 'helper' }]);
  });

  it('503 on open keeps waiting', async () => {
    rig.app.notReadyUntilMs = 6_000;
    rig.app.answerWith('allow', ALLOW);
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(ALLOW);
    expect(openRequests().length).toBeGreaterThan(1);
  });

  it('deadline at 570 s prints deny with PARK_REASON and writes one ParkRecord with the input hash and redacted text, no full command', async () => {
    const secret = `ghp_${randomBytes(18).toString('hex')}`;
    const command = `curl -H "Authorization: Bearer ${secret}" https://acme.invalid/x && ${DANGER}`;
    const result = await check(bashCall(command));
    expect(rig.clock.elapsedMs()).toBe(570_000);
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    const waits = rig.app.requestsTo(/\/answer$/).map((p) => p.query['waitSeconds']);
    expect(waits.at(-1)).toBe('10');
    const records = rig.parked();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      v: 1,
      sessionId: SESSION,
      cwd: 'C:\\work\\acme-app',
      tool: 'Bash',
      toolUseId: 'toolu_01DEMO00000000000001',
      inputHash: hashToolInput('Bash', { command, description: 'demo step' }),
      commandRedacted: redact(command),
      ruleIds: ['demo-rule'],
      source: 'helper',
      reason: 'deadline',
    });
    expect(rig.parkedRaw()[0]).not.toContain(secret);
  });

  it('app unreachable at start denies at once and writes a ParkRecord with reason app-unreachable', async () => {
    rig.app.down = true;
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.clock.elapsedMs()).toBe(0);
    expect(rig.parked()).toMatchObject([{ reason: 'app-unreachable', source: 'helper' }]);
  });

  it('a missing ORCHTOPUS_SESSION denies at once and writes no record', async () => {
    rig.env['ORCHTOPUS_SESSION'] = undefined;
    const result = await check(bashCall(DANGER));
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.app.requests).toEqual([]);
    expect(rig.parked()).toEqual([]);
  });

  it('an edit tool call on .claude/settings.json is classified', async () => {
    const seen: ClassifyInput[] = [];
    const selfConfig: Classify = (input) => {
      seen.push(input);
      const path = (input.input as { file_path?: string }).file_path ?? '';
      return Promise.resolve(
        path.endsWith('.claude\\settings.json')
          ? { kind: 'hold', ruleIds: ['self-config'] }
          : { kind: 'pass' },
      );
    };
    const stdin = fixture('PreToolUse.edit', {
      tool_input: {
        file_path: 'C:\\work\\acme-app\\.claude\\settings.json',
        old_string: '{}',
        new_string: '{"permissions":{}}',
        replace_all: false,
      },
    });
    rig.app.answerWith('allow', ALLOW);
    const result = await check(stdin, { classify: () => Promise.resolve(selfConfig) });
    expect(JSON.parse(result.stdout)).toEqual(ALLOW);
    expect(seen[0]).toEqual({
      tool: 'Edit',
      input: (JSON.parse(stdin) as { tool_input: unknown }).tool_input,
      cwd: 'C:\\work\\acme-app',
      worktree: 'C:\\work\\acme-app',
      projectId: '',
      protectedBranches: [],
    });
    expect(openRequests()[0]).toMatchObject({
      tool: 'Edit',
      commandFull: null,
      ruleIds: ['self-config'],
    });
    const plain = await check(fixtureText('PreToolUse.edit'), {
      classify: () => Promise.resolve(selfConfig),
    });
    expect(plain).toEqual({ exitCode: 0, stdout: '' });
  });

  it('a classify failure holds the call as unreadable-command', async () => {
    rig.app.answerWith('allow', ALLOW);
    const failing: Classify = () => Promise.reject(new Error('parser failed'));
    await check(bashCall(DANGER), { classify: () => Promise.resolve(failing) });
    expect(openRequests()[0]?.ruleIds).toEqual(['unreadable-command']);
  });

  it('unreadable stdin exits 2', async () => {
    for (const stdin of ['', '{oops', '[]', 'null', '{"hook_event_name":"PreToolUse"}']) {
      const result = await check(stdin);
      expect(result).toEqual({
        exitCode: 2,
        stdout: '',
        stderr: 'Orchtopus could not read this tool call, so it blocked it.',
      });
    }
    expect(rig.app.requests).toEqual([]);
  });

  it('a shell call without a command text is denied with PARK_REASON', async () => {
    const result = await check(fixture('PreToolUse.bash', { tool_input: { description: 'x' } }));
    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.app.requests).toEqual([]);
  });

  // Review Focus 1 (pinned). About 420 retries of one second each (hello, open, poll) from
  // 150 s to the deadline, each with real file reads, hence the longer timeout.
  it('app restart during a hold', { timeout: 90_000 }, async () => {
    const oldKey = rig.app.privateKey;
    rig.app.restartAt(100_000);
    rig.app.answerWith('allow', ALLOW, 150_000, {}, oldKey);
    const result = await check(bashCall(DANGER));

    expect(JSON.parse(result.stdout)).toEqual(deny(PARK_REASON));
    expect(rig.clock.elapsedMs()).toBe(570_000);
    expect(rig.parked()).toHaveLength(1);

    const opens = rig.app.requests.filter((r) => r.path === '/v1/cases');
    const first = opens[0]?.body as OpenCaseRequest;
    const after = opens.filter((r) => r.at >= 100_000);
    expect(after.length).toBeGreaterThan(0);
    for (const again of after) {
      const body = again.body as OpenCaseRequest;
      expect(body.askerNonce).toBe(first.askerNonce);
      expect(body.toolUseId).toBe(first.toolUseId);
      expect(body.inputHash).toBe(first.inputHash);
      expect(body.cwd).toBe(first.cwd);
      expect(body.sessionId).toBe(first.sessionId);
    }
    // Hello again after the restart, before the open request is re-sent.
    const firstReopen = after[0]?.at ?? 0;
    const hellosAfter = rig.app
      .requestsTo('/v1/hello')
      .filter((r) => r.at >= 100_000 && r.at <= firstReopen);
    expect(hellosAfter.length).toBeGreaterThan(0);
    // From 150 s on, every rejoin got the old-key allow at once (check order step 2) and the
    // helper refused it each time, until the deadline.
    const rejoinsAfter = rig.app.requestsTo('/v1/cases').filter((r) => r.at >= 150_000);
    expect(rejoinsAfter.length).toBeGreaterThan(400);
  });
});
