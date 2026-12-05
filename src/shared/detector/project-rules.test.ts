import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { activeRules, loadRules, projectRulesOf } from './project-rules';
import { SHIPPED_RULES } from './rules-schema';
import type { RuleDef, RuleSettings } from './types';

const temp = mkdtempSync(join(tmpdir(), 'orchtopus-rules-'));
afterAll(() => {
  rmSync(temp, { recursive: true, force: true });
});

const SETTINGS: RuleSettings = { disabled: [], enabled: [], exemptRegenerable: true };
let counter = 0;

function fileWith(content: unknown): string {
  const path = join(temp, `danger-rules-${String(counter++)}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

const NEW_RULE: RuleDef = {
  id: 'acme-reset-db',
  kind: 'hold',
  default: true,
  title: 'Reset the demo database',
  plain: 'Deletes every row of the demo database.',
  match: [{ program: ['acme-db'], sub: ['reset'] }],
};

const shipped = () => activeRules({ shipped: SHIPPED_RULES, projectRules: [], settings: SETTINGS });

describe('loadRules', () => {
  it('no project file gives the shipped active set', async () => {
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: null,
      settings: SETTINGS,
    });
    expect(loaded.refused).toEqual([]);
    expect(loaded.rules).toEqual(shipped());
    const missing = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: join(temp, 'missing.json'),
      settings: SETTINGS,
    });
    expect(missing).toEqual(loaded);
  });

  it.each([
    [
      'an unless on a shipped id',
      {
        rules: [
          {
            ...NEW_RULE,
            id: 'git-force-push',
            match: [{ program: ['git'], sub: ['push'], unless: [{ flag: ['-f'] }] }],
          },
        ],
      },
    ],
    [
      'a shipped id switched off in the file',
      { rules: [{ ...NEW_RULE, id: 'git-clean', default: false }] },
    ],
    ['a shipped id switched off by a disable list', { disable: ['git-clean'] }],
    ['a regenerableFolders entry', { regenerableFolders: ['src'] }],
    ['a shellInitAllow entry', { shellInitAllow: ['eval "$(acme env)"'] }],
    ['a kind change of a shipped rule', { rules: [{ ...NEW_RULE, id: 'pr-block', kind: 'hold' }] }],
    ['a duplicate shipped id', { rules: [{ ...NEW_RULE, id: 'deploy' }] }],
    ['an exemptRegenerable value that is not a boolean', { exemptRegenerable: 'yes' }],
    ['an unknown key', { prToolNames: [] }],
  ])('refuses %s', async (_name, content) => {
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: fileWith(content),
      settings: SETTINGS,
    });
    expect(loaded.refused).toHaveLength(1);
    expect(loaded.refused[0]?.reason).not.toBe('');
    // The shipped active set is identical in every refused case.
    expect(loaded.rules.rules).toEqual(shipped().rules);
    expect(loaded.rules.settings).toEqual(SETTINGS);
  });

  it('accepts a new rule, switching delete-wildcard on and exemptRegenerable: false', async () => {
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: fileWith({
        rules: [NEW_RULE],
        enable: ['delete-wildcard'],
        exemptRegenerable: false,
      }),
      settings: SETTINGS,
    });
    expect(loaded.refused).toEqual([]);
    const ids = loaded.rules.rules.map((r) => r.id);
    expect(ids).toContain('acme-reset-db');
    expect(ids).toContain('delete-wildcard');
    expect(loaded.rules.settings.exemptRegenerable).toBe(false);
    expect(loaded.rules.rulesVersion).not.toBe(SHIPPED_RULES.rulesVersion);
    expect(loaded.rules.rulesVersion.startsWith(`${SHIPPED_RULES.rulesVersion}+`)).toBe(true);
  });

  it('a refused entry does not drop the accepted ones', async () => {
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: fileWith({ rules: [NEW_RULE, { ...NEW_RULE, id: 'deploy' }] }),
      settings: SETTINGS,
    });
    expect(loaded.refused.map((r) => r.entry)).toEqual(['rules[1] (deploy)']);
    expect(loaded.rules.rules.map((r) => r.id)).toContain('acme-reset-db');
  });

  it('bad JSON refuses the whole file and returns one refusal naming the file', async () => {
    const path = fileWith('{ "rules": [');
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: path,
      settings: SETTINGS,
    });
    expect(loaded.refused).toEqual([{ entry: path, reason: expect.any(String) as string }]);
    expect(loaded.rules).toEqual(shipped());
  });

  it('activeRules over the accepted copy equals loadRules over the file', async () => {
    const loaded = await loadRules({
      shipped: SHIPPED_RULES,
      projectFile: fileWith({
        rules: [NEW_RULE],
        enable: ['git-rebase'],
        exemptRegenerable: false,
      }),
      settings: { disabled: ['deploy'], enabled: [], exemptRegenerable: true },
    });
    const copy = JSON.parse(
      JSON.stringify({
        projectRules: projectRulesOf(loaded.rules),
        settings: loaded.rules.settings,
      }),
    ) as { projectRules: RuleDef[]; settings: RuleSettings };
    expect(activeRules({ shipped: SHIPPED_RULES, ...copy })).toEqual(loaded.rules);
  });

  it('user settings switch shipped rules off and on', () => {
    const active = activeRules({
      shipped: SHIPPED_RULES,
      projectRules: [],
      settings: { disabled: ['deploy'], enabled: ['git-rebase'], exemptRegenerable: true },
    });
    const ids = active.rules.map((r) => r.id);
    expect(ids).not.toContain('deploy');
    expect(ids).toContain('git-rebase');
    expect(ids).not.toContain('delete-wildcard');
  });
});
