import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCaseRequest } from '../../shared/api-types';
import { generateDecisionKeys } from '../../shared/decision-signing';
import { hashToolInput } from '../../shared/hash';
import type { AnswerBody } from '../../shared/signed-types';
import { runHelper } from '../index';
import { fixture, fixtureText, makeRig, SESSION, type Rig } from '../testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

const allowAlways = {
  hookSpecificOutput: {
    hookEventName: 'PermissionRequest',
    decision: {
      behavior: 'allow',
      updatedPermissions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'node -e:*' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    },
  },
};

function ask(stdin = fixtureText('PermissionRequest.bash-interactive')) {
  return runHelper(rig.io(['ask'], stdin));
}

function openRequests(): OpenCaseRequest[] {
  return rig.app.requestsTo('/v1/cases').map((r) => r.body as OpenCaseRequest);
}

function polls() {
  return rig.app.requestsTo(/^\/v1\/cases\/[^/]+\/answer$/);
}

describe('ask', () => {
  it.each(['', '.bom', '.crlf'])(
    'prints allow with updatedPermissions (destination session) after a verified allow%s',
    async (variant) => {
      rig.app.answerWith('allow', allowAlways, 45_000);
      const result = await ask(fixtureText(`PermissionRequest.bash-interactive${variant}`));
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(allowAlways);
      expect(rig.clock.elapsedMs()).toBe(45_000);
    },
  );

  it('prints deny with the note and interrupt true', async () => {
    const deny = {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Use the test script instead.', interrupt: true },
      },
    };
    rig.app.answerWith('deny', deny);
    const result = await ask();
    expect(result).toEqual({ exitCode: 0, stdout: JSON.stringify(deny) });
  });

  it.each(['', '.bom', '.crlf'])(
    'AskUserQuestion prints allow with updatedInput.answers%s',
    async (variant) => {
      const input = JSON.parse(
        fixtureText('PermissionRequest.ask-user-question').replace(/^\uFEFF/, ''),
      ) as { tool_input: unknown };
      const answer = {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: {
              ...(input.tool_input as object),
              answers: { 'Do you prefer red or blue?': 'Blue' },
            },
          },
        },
      };
      rig.app.answerWith('allow', answer);
      const result = await ask(fixtureText(`PermissionRequest.ask-user-question${variant}`));
      expect(JSON.parse(result.stdout)).toEqual(answer);
      const open = openRequests()[0];
      expect(open).toMatchObject({ kind: 'question', tool: 'AskUserQuestion' });
      expect(open?.questions).toEqual((input.tool_input as { questions: unknown }).questions);
    },
  );

  it('closed exits 0 with no output', async () => {
    // K1: after a terminal Yes the hook stays alive; its waiting poll learns "closed".
    rig.app.decide(() => ({ status: 'closed' }), 30_000);
    const result = await ask();
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.clock.elapsedMs()).toBe(30_000);
  });

  it('the open request of a PermissionRequest has toolUseId null', async () => {
    rig.app.decide(() => ({ status: 'closed' }));
    await ask(
      fixture('PermissionRequest.bash-interactive', { tool_use_id: 'toolu_01DEMO00000000000009' }),
    );
    const open = openRequests()[0];
    const toolInput = {
      command: 'node -e "console.log(\'K7_DIALOG\')"',
      description: 'Print K7_DIALOG via node',
    };
    expect(open).toMatchObject({
      v: 1,
      kind: 'permission',
      sessionId: SESSION,
      via: 'helper',
      toolUseId: null,
      tool: 'Bash',
      input: toolInput,
      inputHash: hashToolInput('Bash', toolInput),
      cwd: 'C:\\work\\acme-app',
      commandFull: toolInput.command,
      description: 'Print K7_DIALOG via node',
      lookupOnly: false,
      deadlineAt: new Date(rig.clock.startMs + 570_000).toISOString(),
    });
    expect(open?.askerNonce).toMatch(/^[0-9a-f]{32}$/);
    expect(open?.permissionSuggestions).toHaveLength(1);
  });

  it('exits 0 with no output at 570 s and the last poll waits only the remaining seconds', async () => {
    const result = await ask();
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.clock.elapsedMs()).toBe(570_000);
    const waits = polls().map((p) => p.query['waitSeconds']);
    expect(waits).toHaveLength(29);
    expect(waits.slice(0, 28).every((w) => w === '20')).toBe(true);
    expect(waits.at(-1)).toBe('10');
    expect(openRequests()).toHaveLength(1);
    const nonce = openRequests()[0]?.askerNonce;
    expect(polls().every((p) => p.query['nonce'] === nonce)).toBe(true);
  });

  it('503 on open keeps waiting', async () => {
    rig.app.notReadyUntilMs = 4_000;
    rig.app.answerWith('allow', allowAlways);
    const result = await ask();
    expect(JSON.parse(result.stdout)).toEqual(allowAlways);
    expect(openRequests().length).toBeGreaterThan(1);
  });

  const oldKey = generateDecisionKeys().privateKey;
  const bad: [string, Partial<AnswerBody>, boolean][] = [
    ['bad signature', {}, true],
    ['wrong case', { caseId: 'case-99' }, false],
    ['wrong nonce', { askerNonce: 'f'.repeat(32) }, false],
    ['wrong inputHash', { inputHash: 'e'.repeat(64) }, false],
    ['wrong cwd', { cwd: 'C:\\work\\acme-web' }, false],
    ['expired', { expiresAt: new Date(Date.UTC(2026, 0, 1)).toISOString() }, false],
  ];

  // The bad answer comes late, so the retries until the deadline stay few.
  const LATE = 560_000;

  it.each(bad)('%s gives no output', async (_name, overrides, foreignKey) => {
    rig.app.answerWith('allow', allowAlways, LATE, overrides, foreignKey ? oldKey : undefined);
    const result = await ask();
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    // The rejected answer is "no decision": the asker keeps asking until its deadline.
    expect(openRequests().length).toBeGreaterThan(1);
    expect(rig.clock.elapsedMs()).toBe(570_000);
  });

  it('old key gives no output', async () => {
    const before = rig.app.privateKey;
    rig.app.restart();
    rig.app.answerWith('allow', allowAlways, LATE, {}, before);
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(openRequests().length).toBeGreaterThan(1);
  });

  it.each(['closed', 'park'] as const)(
    'a verified signed %s body gives no output',
    async (outcome) => {
      rig.app.answerWith(outcome, {});
      expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
      expect(rig.clock.elapsedMs()).toBe(0);
      expect(polls()).toHaveLength(1);
    },
  );

  it('app unreachable at start exits 0 at once and opens no case', async () => {
    rig.app.down = true;
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.clock.elapsedMs()).toBe(0);
    expect(rig.app.requests).toEqual([]);
    rig.app.down = false;
    rig.app.helloBroken = true;
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(openRequests()).toEqual([]);
    expect(rig.app.tokenRequests()).toEqual([]);
  });

  it('updatedPermissions with a destination other than session is not printed', async () => {
    const decision = allowAlways.hookSpecificOutput.decision;
    rig.app.answerWith('allow', {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          ...decision,
          updatedPermissions: [
            ...decision.updatedPermissions,
            { ...decision.updatedPermissions[0], destination: 'localSettings' },
          ],
        },
      },
    });
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(polls()).toHaveLength(1);
  });

  it.each([
    ['setMode', { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }],
    ['addDirectories', { type: 'addDirectories', directories: ['C:/'], destination: 'session' }],
    [
      'replaceRules',
      { type: 'replaceRules', rules: [], behavior: 'allow', destination: 'session' },
    ],
    ['no type', { rules: [], behavior: 'allow', destination: 'session' }],
  ])('an updatedPermissions entry of type %s is not printed', async (_name, entry) => {
    rig.app.answerWith('allow', {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedPermissions: [entry] },
      },
    });
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(polls()).toHaveLength(1);
  });

  it('updatedInput on a tool other than AskUserQuestion is not printed', async () => {
    rig.app.answerWith('allow', {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { command: 'echo other' } },
      },
    });
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(polls()).toHaveLength(1);
  });

  it('a 401 on the first open request exits 0 at once with no output', async () => {
    rig.app.token = randomBytes(32).toString('hex');
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.clock.elapsedMs()).toBe(0);
    expect(openRequests()).toHaveLength(1);
  });

  it.each([409, 403, 422])('a %i on the poll gives no output at once', async (status) => {
    const result = await runHelper(
      rig.io(['ask'], fixtureText('PermissionRequest.bash-interactive'), {
        get: (url, token, timeoutMs) =>
          url.includes('/answer')
            ? Promise.resolve({ status, body: '{}' })
            : rig.app.get(url, token, timeoutMs),
      }),
    );
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.clock.elapsedMs()).toBe(0);
  });

  it('a hookOutput with another event name is not printed', async () => {
    rig.app.answerWith('allow', {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    });
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(polls()).toHaveLength(1);
  });

  it('a hookOutput whose behavior differs from the outcome is not printed', async () => {
    rig.app.answerWith('allow', {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'ask' } },
    });
    expect(await ask()).toEqual({ exitCode: 0, stdout: '' });
    expect(polls()).toHaveLength(1);
  });

  it('unreadable stdin exits 0 with no output and no app call', async () => {
    for (const stdin of ['', '{oops', '[]', 'null']) {
      expect(await ask(stdin)).toEqual({ exitCode: 0, stdout: '' });
    }
    expect(rig.app.requests).toEqual([]);
  });

  it('never loads the detector', async () => {
    const classify = vi.fn();
    rig.app.answerWith('closed', {});
    await runHelper(
      rig.io(['ask'], fixtureText('PermissionRequest.bash-interactive'), { classify }),
    );
    expect(classify).not.toHaveBeenCalled();
  });
});
