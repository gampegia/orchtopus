import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFiles } from '../../main/data-folder';
import type { Classify, ClassifyInput } from '../../shared/cases';
import { generateDecisionKeys, signHello, signVerdict } from '../../shared/decision-signing';
import { hashToolInput } from '../../shared/hash';
import type { VerdictBody } from '../../shared/signed-types';
import { runHelper } from '../index';
import type { HelperIo } from '../io';
import { fixtureText, makeRig, SESSION, type Rig } from '../testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

const INPUT = { command: 'git push --force origin main', description: 'push' };
const BOUND = {
  askerNonce: 'b'.repeat(32),
  sessionId: SESSION,
  inputHash: hashToolInput('Bash', INPUT),
  cwd: 'C:\\work\\acme-app',
};

function run(argv: string[], stdin: unknown, overrides: Partial<HelperIo> = {}) {
  const text = typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
  return runHelper(rig.io(argv, text, overrides));
}

async function verify(stdin: unknown): Promise<unknown> {
  const result = await run(['verify'], stdin);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

function signedAnswer(overrides = {}, key = rig.app.privateKey) {
  return rig.app.signAnswer(
    {
      id: 'case-3',
      request: { ...BOUND } as Parameters<typeof rig.app.signAnswer>[0]['request'],
    },
    'allow',
    {},
    overrides,
    key,
  );
}

function signedVerdict(overrides: Partial<VerdictBody> = {}, key = rig.app.privateKey) {
  return signVerdict(key, {
    v: 1,
    ...BOUND,
    rulesVersion: 'demo-1',
    verdict: { kind: 'hold', ruleIds: ['force-push'] },
    expiresAt: new Date(rig.clock.nowMs() + 60_000).toISOString(),
    ...overrides,
  });
}

const foreign = generateDecisionKeys().privateKey;

describe('verify', () => {
  it('verify answer: ok for a good signature', async () => {
    expect(
      await verify({
        kind: 'answer',
        signed: signedAnswer(),
        expect: { caseId: 'case-3', ...BOUND },
      }),
    ).toEqual({ ok: true, outcome: 'allow' });
  });

  it.each([
    ['bad-signature', {}, foreign, {}],
    ['case-mismatch', {}, undefined, { caseId: 'case-4' }],
    ['nonce-mismatch', {}, undefined, { askerNonce: 'c'.repeat(32) }],
    ['session-mismatch', {}, undefined, { sessionId: 'c0ffee00-other' }],
    ['input-mismatch', {}, undefined, { inputHash: 'd'.repeat(64) }],
    ['cwd-mismatch', {}, undefined, { cwd: 'C:\\work\\acme-web' }],
    ['expired', { expiresAt: '2026-01-01T00:00:00.000Z' }, undefined, {}],
  ])('verify answer: ok false for %s', async (reason, overrides, key, expectPatch) => {
    expect(
      await verify({
        kind: 'answer',
        signed: signedAnswer(overrides, key),
        expect: { caseId: 'case-3', ...BOUND, ...expectPatch },
      }),
    ).toEqual({ ok: false, reason });
  });

  it('verify answer without expect.caseId is malformed', async () => {
    expect(await verify({ kind: 'answer', signed: signedAnswer(), expect: BOUND })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('verify verdict: ok with the verdict kind', async () => {
    expect(await verify({ kind: 'verdict', signed: signedVerdict(), expect: BOUND })).toEqual({
      ok: true,
      outcome: 'hold',
    });
  });

  it.each([
    ['bad-signature', {}, foreign, {}],
    ['nonce-mismatch', {}, undefined, { askerNonce: 'c'.repeat(32) }],
    ['session-mismatch', {}, undefined, { sessionId: 'c0ffee00-other' }],
    ['input-mismatch', {}, undefined, { inputHash: 'd'.repeat(64) }],
    ['cwd-mismatch', {}, undefined, { cwd: 'C:\\work\\acme-web' }],
    ['expired', { expiresAt: '2026-01-01T00:00:00.000Z' }, undefined, {}],
  ])('verify verdict: ok false for %s', async (reason, overrides, key, expectPatch) => {
    expect(
      await verify({
        kind: 'verdict',
        signed: signedVerdict(overrides, key),
        expect: { ...BOUND, ...expectPatch },
      }),
    ).toEqual({ ok: false, reason });
  });

  it('verify hello: ok for a good signature, ok false when nonce, port or pid differ', async () => {
    const nonce = 'a'.repeat(32);
    const sig = signHello(rig.app.privateKey, { nonce, port: 4321, pid: 77 });
    const items = [
      { kind: 'hello', sig, nonce, port: 4321, pid: 77 },
      { kind: 'hello', sig, nonce: 'b'.repeat(32), port: 4321, pid: 77 },
      { kind: 'hello', sig, nonce, port: 4322, pid: 77 },
      { kind: 'hello', sig, nonce, port: 4321, pid: 78 },
      {
        kind: 'hello',
        sig: signHello(foreign, { nonce, port: 4321, pid: 77 }),
        nonce,
        port: 4321,
        pid: 77,
      },
    ];
    expect(await verify(items)).toEqual([
      { ok: true },
      { ok: false, reason: 'bad-signature' },
      { ok: false, reason: 'bad-signature' },
      { ok: false, reason: 'bad-signature' },
      { ok: false, reason: 'bad-signature' },
    ]);
  });

  it('checks hello, verdict and answer in one run', async () => {
    const nonce = 'a'.repeat(32);
    const hello = {
      kind: 'hello',
      sig: signHello(rig.app.privateKey, { nonce, port: 1, pid: 2 }),
      nonce,
      port: 1,
      pid: 2,
    };
    expect(
      await verify([
        hello,
        { kind: 'verdict', signed: signedVerdict(), expect: BOUND },
        { kind: 'answer', signed: signedAnswer(), expect: { caseId: 'case-3', ...BOUND } },
      ]),
    ).toEqual([{ ok: true }, { ok: true, outcome: 'hold' }, { ok: true, outcome: 'allow' }]);
  });

  it('verify reads stdin only; an argv payload is ignored', async () => {
    const item = { kind: 'answer', signed: signedAnswer(), expect: { caseId: 'case-3', ...BOUND } };
    const result = await run(['verify', JSON.stringify(item)], '');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a malformed item, unknown kind or missing key gives ok false', async () => {
    expect(await verify([{ kind: 'other' }, { kind: 'answer', signed: {} }, 42])).toEqual([
      { ok: false, reason: 'malformed' },
      { ok: false, reason: 'malformed' },
      { ok: false, reason: 'malformed' },
    ]);
    rig.env['ORCHTOPUS_STATE'] = undefined;
    expect(
      await verify({
        kind: 'answer',
        signed: signedAnswer(),
        expect: { caseId: 'case-3', ...BOUND },
      }),
    ).toEqual({ ok: false, reason: 'no-key' });
  });

  it('accepts a payload with a BOM and CRLF line ends', async () => {
    const item = { kind: 'verdict', signed: signedVerdict(), expect: BOUND };
    const text = `\uFEFF${JSON.stringify(item, null, 2).replaceAll('\n', '\r\n')}\r\n`;
    expect(await verify(text)).toEqual({ ok: true, outcome: 'hold' });
  });
});

describe('classify', () => {
  function writeContext(value: unknown, bom = false): void {
    const file = sessionFiles(rig.app.paths, SESSION).context;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${bom ? '\uFEFF' : ''}${JSON.stringify(value)}`);
  }

  const context = {
    v: 1,
    worktree: 'C:\\work\\acme-app\\.claude\\worktrees\\upload-fix',
    projectId: 'acme-app',
    protectedBranches: ['main', 'release'],
    gitExe: 'C:\\Program Files\\Git\\cmd\\git.exe',
    hooksDir: 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus\\bin\\no-hooks',
    home: 'C:\\Users\\demo',
    dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\Orchtopus',
    ruleSettings: { disabled: [], enabled: [], exemptRegenerable: true },
    projectRules: [],
  };

  it('classify prints the Verdict of the injected Classify and fills worktree, projectId and protected branches from context.json', async () => {
    writeContext(context, true);
    const seen: ClassifyInput[] = [];
    const classify: Classify = (input) => {
      seen.push(input);
      return Promise.resolve({ kind: 'hold', ruleIds: ['force-push'] });
    };
    const result = await run(
      ['classify', '--session', SESSION],
      { tool: 'Bash', input: INPUT, cwd: 'C:\\work\\acme-app' },
      { classify: () => Promise.resolve(classify) },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'hold', ruleIds: ['force-push'] });
    expect(seen[0]).toEqual({
      tool: 'Bash',
      input: INPUT,
      cwd: 'C:\\work\\acme-app',
      worktree: context.worktree,
      projectId: 'acme-app',
      protectedBranches: ['main', 'release'],
    });
  });

  it('fields on stdin win over context.json', async () => {
    writeContext(context);
    const seen: ClassifyInput[] = [];
    const classify: Classify = (input) => {
      seen.push(input);
      return Promise.resolve({ kind: 'pass' });
    };
    await run(
      ['classify', '--session', SESSION],
      {
        tool: 'Bash',
        input: INPUT,
        cwd: 'C:\\x',
        worktree: 'C:\\y',
        projectId: 'acme-web',
        protectedBranches: [],
      },
      { classify: () => Promise.resolve(classify) },
    );
    expect(seen[0]).toMatchObject({
      worktree: 'C:\\y',
      projectId: 'acme-web',
      protectedBranches: [],
    });
  });

  it.each([
    ['the detector throws', () => Promise.resolve<Classify>(() => Promise.reject(new Error('x')))],
    ['the loader throws', () => Promise.reject(new Error('load failed'))],
    [
      'the verdict is not one',
      () => Promise.resolve<Classify>(() => Promise.resolve({ kind: 'maybe' } as never)),
    ],
  ])('a classify failure prints hold unreadable-command (%s)', async (_name, loader) => {
    const result = await run(
      ['classify'],
      { tool: 'Bash', input: INPUT, cwd: 'C:\\work\\acme-app' },
      { classify: loader },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
  });

  it('an unreadable request prints hold unreadable-command', async () => {
    for (const stdin of ['', '{oops', '{"tool":1}']) {
      const result = await run(['classify'], stdin);
      expect(JSON.parse(result.stdout)).toEqual({ kind: 'hold', ruleIds: ['unreadable-command'] });
    }
  });

  it('state mode never calls loadClassify', async () => {
    const classify = vi.fn();
    await runHelper(rig.io(['state'], fixtureText('PreToolUse.bash'), { classify }));
    await runHelper(rig.io(['verify'], '{}', { classify }));
    expect(classify).not.toHaveBeenCalled();
  });
});
