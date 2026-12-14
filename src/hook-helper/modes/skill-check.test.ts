import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OpenCaseRequest } from '../../shared/api-types';
import { generateDecisionKeys } from '../../shared/decision-signing';
import { parseEnvelope } from '../../shared/hook-envelope';
import { runHelper } from '../index';
import type { HelperIo } from '../io';
import type { FakeApp } from '../testing/fake-app';
import { fixture, fixtureText, holdAll, makeRig, passAll, type Rig } from '../testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

const NEXT_STEP = 'run it as a normal command so the user can allow it';

function skillCall(command: unknown): string {
  return fixture('PreSkillShellCommand.skill-bash-first', { tool_input: { command } });
}

function skillCheck(stdin: string, overrides: Partial<HelperIo> = {}) {
  return runHelper(rig.io(['skill-check'], stdin, overrides));
}

/** The app answers a lookup with a signed answer of this outcome. */
function answerLookup(app: FakeApp, outcome: 'allow' | 'deny', key = app.privateKey): void {
  app.onOpen = (req) => ({
    status: 200,
    body: JSON.stringify({
      status: 'answered',
      caseId: 'case-7',
      signed: app.signAnswer({ id: 'case-7', request: req }, outcome, {}, {}, key),
    }),
  });
}

describe('skill-check', () => {
  const VARIANTS = ['', '.bom', '.crlf'];

  it.each(VARIANTS)('a normal command exits 0 and makes no app call (fixture%s)', async (v) => {
    const result = await skillCheck(fixtureText(`PreSkillShellCommand.skill-bash-first${v}`), {
      classify: () => Promise.resolve(passAll),
    });
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests).toEqual([]);
  });

  it.each(VARIANTS)('a held command with a verified release passes (fixture%s)', async (v) => {
    answerLookup(rig.app, 'allow');
    const result = await skillCheck(fixtureText(`PreSkillShellCommand.skill-bash-first${v}`));
    expect(result).toEqual({ exitCode: 0, stdout: '' });
  });

  /** The full stderr the helper builds for a block. */
  function blocked(why: string): string {
    return `Orchtopus blocked this skill shell command: ${why} Do not retry it inside the skill: ${NEXT_STEP}.`;
  }

  it.each([
    ['a PR command', skillCall('gh pr merge 3'), 'sessions do not create or merge pull requests.'],
    ['a command without text', skillCall(undefined), 'it could not read the command.'],
    ['unreadable stdin', '{oops', 'it could not read the command.'],
    ['empty stdin', '', 'it could not read the command.'],
  ])('%s exits 2 with a stderr reason that names the next step', async (_name, stdin, why) => {
    const result = await skillCheck(stdin, { classify: () => Promise.resolve(passAll) });
    expect(result).toEqual({ exitCode: 2, stdout: '', stderr: blocked(why) });
    expect(rig.app.requests).toEqual([]);
  });

  it('a hard-block verdict exits 2 with the reason and the next step', async () => {
    const result = await skillCheck(skillCall('git push --force'), {
      classify: () =>
        Promise.resolve(() =>
          Promise.resolve({ kind: 'hard-block', ruleId: 'demo', reason: 'Push your branch.' }),
        ),
    });
    expect(result).toEqual({ exitCode: 2, stdout: '', stderr: blocked('Push your branch.') });
    expect(rig.app.requests).toEqual([]);
  });

  it('a dangerous command sends one lookupOnly request and a verified allow passes', async () => {
    answerLookup(rig.app, 'allow');
    const result = await skillCheck(skillCall('git push --force'));
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    const opens = rig.app.requestsTo('/v1/cases').map((r) => r.body as OpenCaseRequest);
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ kind: 'danger', lookupOnly: true, ruleIds: ['demo-rule'] });
  });

  const failures: [string, (app: FakeApp) => void][] = [
    ['none', () => undefined],
    [
      'a verified deny',
      (app) => {
        answerLookup(app, 'deny');
      },
    ],
    [
      'a bad signature',
      (app) => {
        answerLookup(app, 'allow', generateDecisionKeys().privateKey);
      },
    ],
    ['500', (app) => (app.onOpen = () => ({ status: 500, body: '{}' }))],
    ['503', (app) => (app.notReadyUntilMs = 60_000)],
    ['a broken body', (app) => (app.onOpen = () => ({ status: 200, body: '{"status":1}' }))],
  ];

  it.each(failures)('%s exits 2 with the next-step reason', async (_name, arrange) => {
    arrange(rig.app);
    const result = await skillCheck(skillCall('git push --force'));
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(blocked('it needs the user to allow it.'));
    expect(rig.app.requestsTo('/v1/cases')).toHaveLength(1);
  });

  it('app unreachable exits 2 at once', async () => {
    rig.app.down = true;
    const result = await skillCheck(skillCall('git push --force'));
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(blocked('it needs the user to allow it.'));
    expect(rig.clock.elapsedMs()).toBe(0);
  });

  it.each([
    // The hello times out after 3 s: unreachable.
    [60_000, 3_000],
    // The hello takes 2.9 s; the lookup gets the 1.6 s left of the 4.5 s budget.
    [2_900, 4_500],
  ])('the whole mode ends within 5 s on a slow app (%i ms per request)', async (delay, elapsed) => {
    rig.app.delayMs = delay;
    answerLookup(rig.app, 'allow');
    const helloTimeouts: number[] = [];
    const result = await skillCheck(skillCall('git push --force'), {
      get: (url, token, timeoutMs) => {
        if (url.includes('/v1/hello')) helloTimeouts.push(timeoutMs);
        return rig.app.get(url, token, timeoutMs);
      },
    });
    expect(result.exitCode).toBe(2);
    expect(helloTimeouts).toEqual([3_000]);
    expect(rig.clock.elapsedMs()).toBe(elapsed);
  });

  it('it never polls and opens no case', async () => {
    answerLookup(rig.app, 'deny');
    await skillCheck(skillCall('git push --force'));
    rig.app.onOpen = null;
    await skillCheck(skillCall('git push --force'));
    expect(rig.app.requestsTo(/\/answer$/)).toEqual([]);
    expect(rig.app.cases.size).toBe(0);
    for (const open of rig.app.requestsTo('/v1/cases')) {
      expect((open.body as OpenCaseRequest).lookupOnly).toBe(true);
    }
  });

  it.each([401, 403])(
    'a lookup the app refused with %i blocks and spools nothing',
    async (status) => {
      rig.app.onOpen = () => ({ status, body: '{"error":"refused"}' });
      const result = await skillCheck(skillCall('git push --force'));
      expect(result.exitCode).toBe(2);
      expect(rig.spoolLines()).toEqual([]);
    },
  );

  it.each([500, 503])('a lookup answered %i blocks and spools one envelope', async (status) => {
    rig.app.onOpen = () => ({ status, body: '{}' });
    const result = await skillCheck(skillCall('git push --force'));
    expect(result.exitCode).toBe(2);
    expect(rig.spoolLines()).toHaveLength(1);
  });

  it('a block spools an envelope with fields.blocked', async () => {
    await skillCheck(skillCall('gh pr merge 3'), { classify: () => Promise.resolve(holdAll) });
    rig.app.down = true;
    await skillCheck(skillCall('git push --force'));
    const envelopes = rig.spoolLines().map((line) => parseEnvelope(JSON.parse(line)));
    expect(envelopes.map((e) => e?.fields['blocked'])).toEqual(['gh-pr-merge', 'danger']);
    expect(envelopes[0]).toMatchObject({ hook: 'PreSkillShellCommand', mode: 'hook' });
    expect(rig.spoolLines().join('\n')).not.toContain('git push');
  });
});
