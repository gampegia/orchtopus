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
  it('a normal command exits 0 and makes no app call', async () => {
    const result = await skillCheck(fixtureText('PreSkillShellCommand.skill-bash-first'), {
      classify: () => Promise.resolve(passAll),
    });
    expect(result).toEqual({ exitCode: 0, stdout: '' });
    expect(rig.app.requests).toEqual([]);
  });

  it.each([
    ['a PR command', skillCall('gh pr merge 3')],
    ['a command without text', skillCall(undefined)],
    ['unreadable stdin', '{oops'],
    ['empty stdin', ''],
  ])('%s exits 2 with a stderr reason that names the next step', async (_name, stdin) => {
    const result = await skillCheck(stdin, { classify: () => Promise.resolve(passAll) });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(NEXT_STEP);
    expect(rig.app.requests).toEqual([]);
  });

  it('a hard-block verdict exits 2 with the reason and the next step', async () => {
    const result = await skillCheck(skillCall('git push --force'), {
      classify: () =>
        Promise.resolve(() =>
          Promise.resolve({ kind: 'hard-block', ruleId: 'demo', reason: 'Push your branch.' }),
        ),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Push your branch.');
    expect(result.stderr).toContain(NEXT_STEP);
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
    expect(result.stderr).toContain(NEXT_STEP);
    expect(rig.app.requestsTo('/v1/cases')).toHaveLength(1);
  });

  it('app unreachable exits 2 at once', async () => {
    rig.app.down = true;
    const result = await skillCheck(skillCall('git push --force'));
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(NEXT_STEP);
    expect(rig.clock.elapsedMs()).toBe(0);
  });

  it.each([60_000, 2_900])(
    'the whole mode ends within 5 s on a slow app (%i ms per request)',
    async (delay) => {
      rig.app.delayMs = delay;
      answerLookup(rig.app, 'allow');
      const result = await skillCheck(skillCall('git push --force'));
      expect(result.exitCode).toBe(2);
      expect(rig.clock.elapsedMs()).toBeLessThanOrEqual(5_000);
    },
  );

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
