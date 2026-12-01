import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DECIDING_PATTERNS,
  decidingPatterns,
  detectDecidingMods,
  managedPolicyFiles,
  parseLoginType,
  planFallbackC,
  readManagedPolicy,
  type DecidingMod,
  type FallbackInput,
} from './fallback-c';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** A validate output with one hook of this pattern (the recorded shape, trimmed). */
function validateWith(pattern: string, isGate = true): unknown {
  return {
    success: true,
    contents: [{ type: 'hooks', modules: [{ hooks: [{ pattern, isGate }] }] }],
  };
}

const REASON_ONE =
  'acme-notes@synced decides on commands and Orchtopus cannot prove its guard runs first, so it is off in this session. Your other mods run.';
const RED_TEXT =
  'An organisation mod decides on commands ahead of Orchtopus. Holds may be skipped.';

const NO_POLICY = { managedSettings: false, managedMcp: false, login: 'other' } as const;

function plan(deciding: DecidingMod[], overrides: Partial<FallbackInput> = {}) {
  return planFallbackC({ deciding, ...NO_POLICY, ...overrides });
}

const installed: DecidingMod = {
  id: 'acme-lint@acme-market',
  scope: 'user',
  patterns: ['tool.call'],
};
const synced: DecidingMod = { id: 'acme-notes@synced', scope: 'synced', patterns: ['tool.check'] };
const project: DecidingMod = {
  id: 'acme-review@acme-market',
  scope: 'project',
  patterns: ['tool.call'],
};

describe('decidingPatterns', () => {
  it('pins the deciding patterns of spec 2.4', () => {
    expect(DECIDING_PATTERNS).toEqual([
      'tool.call',
      'tool.check',
      'tool.judge',
      'tool.run',
      'classic.PreToolUse',
      'classic.PermissionRequest',
      'plugin.register',
    ]);
  });

  it('a tool.call, tool.check, tool.judge, tool.run, classic.PreToolUse, classic.PermissionRequest or plugin.register hook decides; fs.write with isGate true does not', () => {
    for (const pattern of DECIDING_PATTERNS) {
      expect(decidingPatterns(validateWith(pattern)), pattern).toEqual([pattern]);
      expect(decidingPatterns(validateWith(pattern, false)), pattern).toEqual([pattern]);
    }
    expect(decidingPatterns(validateWith('fs.write', true))).toEqual([]);
    expect(decidingPatterns(validateWith('session.start', true))).toEqual([]);
  });

  it('reads the recorded validate output (user-call-result and crypto-check both hook tool.call)', () => {
    expect(decidingPatterns(JSON.parse(fixture('validate-deciding.json')))).toEqual(['tool.call']);
    expect(decidingPatterns(JSON.parse(fixture('validate-observer.json')))).toEqual(['tool.call']);
  });

  it('reads manifest modules too and lists each pattern once', () => {
    const value = {
      success: true,
      manifest: { modules: [{ hooks: [{ pattern: 'plugin.register' }] }] },
      contents: [{ modules: [{ hooks: [{ pattern: 'tool.run' }, { pattern: 'tool.run' }] }] }],
    };
    expect(decidingPatterns(value)).toEqual(['plugin.register', 'tool.run']);
  });

  it('an unreadable or failed validate output is null', () => {
    expect(decidingPatterns(null)).toBeNull();
    expect(decidingPatterns('text')).toBeNull();
    expect(decidingPatterns({ success: false, contents: [] })).toBeNull();
    expect(decidingPatterns({ success: true, contents: 'x' })).toBeNull();
  });
});

describe('detectDecidingMods', () => {
  const byPath: Record<string, string> = {
    'acme-lint': fixture('validate-deciding.json'),
    'acme-watch': fixture('validate-observer.json'),
    'acme-review': fixture('validate-deciding.json'),
    'acme-notes': JSON.stringify(validateWith('fs.write')),
  };

  it('validates each enabled mod with an install path; built-ins and disabled mods are skipped', async () => {
    const seen: string[] = [];
    const mods = await detectDecidingMods({
      listPlugins: () => Promise.resolve(fixture('plugin-list.json')),
      validate: (installPath) => {
        seen.push(installPath);
        const key = Object.keys(byPath).find((name) => installPath.includes(name));
        return Promise.resolve(key === undefined ? '' : (byPath[key] ?? ''));
      },
    });
    expect(seen).toHaveLength(4);
    expect(seen.some((p) => p.includes('acme-old'))).toBe(false);
    expect(mods).toEqual([
      { id: 'acme-lint@acme-market', scope: 'user', patterns: ['tool.call'] },
      { id: 'acme-watch@acme-market', scope: 'user', patterns: ['tool.call'] },
      { id: 'acme-review@acme-market', scope: 'project', patterns: ['tool.call'] },
    ]);
  });

  it('a mod whose validate fails counts as deciding with unknown patterns', async () => {
    const mods = await detectDecidingMods({
      listPlugins: () =>
        Promise.resolve(
          JSON.stringify([
            { id: 'acme-x@synced', scope: 'synced', enabled: true, installPath: 'C:\\work\\x' },
          ]),
        ),
      validate: () => Promise.reject(new Error('exit 1')),
    });
    expect(mods).toEqual([{ id: 'acme-x@synced', scope: 'synced', patterns: [] }]);
  });

  it('an unreadable plugin list throws', async () => {
    await expect(
      detectDecidingMods({
        listPlugins: () => Promise.resolve('{'),
        validate: () => Promise.resolve(''),
      }),
    ).rejects.toThrow(/plugin list/);
  });
});

describe('planFallbackC', () => {
  it('nothing deciding: nothing off, no notice', () => {
    expect(plan([])).toEqual({ disabled: [], wholeSession: false, allowed: [], notice: null });
  });

  it('an installed mod (id@marketplace) that decides stays on and lands in allowed', () => {
    expect(plan([installed])).toEqual({
      disabled: [],
      wholeSession: false,
      allowed: [{ id: 'acme-lint@acme-market', patterns: ['tool.call'] }],
      notice: null,
    });
  });

  it('a @synced deciding mod is disabled', () => {
    const result = plan([installed, synced]);
    expect(result.disabled).toEqual([synced]);
    expect(result.allowed).toEqual([{ id: 'acme-lint@acme-market', patterns: ['tool.call'] }]);
    expect(result.notice).toEqual({ chip: '1 mod off', text: REASON_ONE, severity: 'info' });
  });

  it('untested sources are disabled: project scope, @inline, @skills-dir', () => {
    const inline: DecidingMod = { id: 'acme-dev@inline', scope: 'user', patterns: ['tool.run'] };
    const skills: DecidingMod = { id: 'acme-s@skills-dir', scope: 'user', patterns: ['tool.run'] };
    expect(plan([project, inline, skills]).disabled).toEqual([project, inline, skills]);
  });

  it('two mods off: chip "2 mods off" and one sentence naming both', () => {
    expect(plan([project, synced]).notice).toEqual({
      chip: '2 mods off',
      text: 'acme-review@acme-market and acme-notes@synced decide on commands and Orchtopus cannot prove its guard runs first, so they are off in this session. Your other mods run.',
      severity: 'info',
    });
  });

  it.each([
    ['a managed settings file', { managedSettings: true }],
    ['managed-mcp.json', { managedMcp: true }],
    ['a Team or Enterprise login', { login: 'team-enterprise' as const }],
  ])('%s sets wholeSession and a red notice', (_name, overrides) => {
    const result = plan([installed, synced], overrides);
    expect(result.wholeSession).toBe(true);
    expect(result.disabled).toEqual([installed, synced]);
    expect(result.allowed).toEqual([]);
    expect(result.notice).toEqual({ chip: '2 mods off', text: RED_TEXT, severity: 'red' });
  });

  it('whole session without a deciding mod still shows the red notice', () => {
    expect(plan([], { managedSettings: true }).notice).toEqual({
      chip: 'Organisation mods',
      text: RED_TEXT,
      severity: 'red',
    });
  });

  it('an unknown login is not whole-session', () => {
    expect(plan([installed], { login: 'unknown' }).wholeSession).toBe(false);
  });
});

describe('parseLoginType', () => {
  const status = (fields: Record<string, unknown>): string => JSON.stringify(fields);

  it('team or enterprise in subscriptionType or planTier, any case', () => {
    expect(parseLoginType(status({ subscriptionType: 'Team', planTier: 'x' }))).toBe(
      'team-enterprise',
    );
    expect(parseLoginType(status({ subscriptionType: 'x', planTier: 'ENTERPRISE_tier' }))).toBe(
      'team-enterprise',
    );
    expect(parseLoginType(status({ planTier: 'acme-team' }))).toBe('team-enterprise');
  });

  it('other values are other', () => {
    expect(parseLoginType(fixture('auth-status.json'))).toBe('other');
  });

  it('a missing field, a non-string field or a failed call is unknown', () => {
    expect(parseLoginType(status({ subscriptionType: 'pro' }))).toBe('unknown');
    expect(parseLoginType(status({ subscriptionType: 'pro', planTier: 3 }))).toBe('unknown');
    expect(parseLoginType(null)).toBe('unknown');
    expect(parseLoginType('not json')).toBe('unknown');
  });
});

describe('managed policy', () => {
  it('names the Windows file locations of the managed settings docs', () => {
    expect(managedPolicyFiles('C:\\Program Files')).toEqual({
      settings: [
        'C:\\Program Files\\ClaudeCode\\managed-settings.json',
        'C:\\Program Files\\ClaudeCode\\managed-settings.d',
      ],
      mcp: ['C:\\Program Files\\ClaudeCode\\managed-mcp.json'],
    });
  });

  it('reports which ones exist', async () => {
    const present = new Set(['C:\\Program Files\\ClaudeCode\\managed-settings.d']);
    await expect(
      readManagedPolicy((path) => Promise.resolve(present.has(path)), 'C:\\Program Files'),
    ).resolves.toEqual({ managedSettings: true, managedMcp: false });
  });

  it('an existence check that fails counts as present', async () => {
    await expect(
      readManagedPolicy(() => Promise.reject(new Error('EACCES')), 'C:\\Program Files'),
    ).resolves.toEqual({ managedSettings: true, managedMcp: true });
  });
});
