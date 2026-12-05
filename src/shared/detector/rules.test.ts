import { describe, expect, it } from 'vitest';
import { PARK_REASON } from '../park-record';
import { PR_BLOCK_REASON } from '../pr-block';
import { sha256Hex } from '../hash';
import { composeParkReason } from './reasons';
import rulesJson from './rules.json';
import { parseRuleFile, SHIPPED_RULES } from './rules-schema';
import type { Analysis, RuleDef } from './types';

const SPEC_IDS = [
  'git-force-push',
  'push-protected-branch',
  'git-discard-changes',
  'delete-recursive',
  'delete-wildcard',
  'git-reset-hard',
  'git-clean',
  'git-branch-delete',
  'git-history-rewrite',
  'git-rebase',
  'git-push-delete',
  'disk-wipe',
  'system-power',
  'package-publish',
  'deploy',
  'database-wipe',
  'database-migrate',
  'run-from-network',
  'unreadable-command',
  'self-config',
  'secret-read',
  'pr-block',
];

function holdAnalysis(rule: RuleDef): Analysis {
  return {
    verdict: { kind: 'hold', ruleIds: [rule.id] },
    findings: [{ ruleId: rule.id, clauseIndex: 0, why: 'pattern', call: null }],
    calls: [],
    labels: [],
    hidden: [],
    commandSha256: sha256Hex('x'),
    redacted: 'x',
    rulesVersion: SHIPPED_RULES.rulesVersion,
  };
}

describe('rules.json', () => {
  it('has every rule id of spec 3.2', () => {
    const ids = SHIPPED_RULES.rules.map((r) => r.id);
    expect([...ids].sort()).toEqual([...SPEC_IDS].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('rulesVersion is a semver string', () => {
    expect(SHIPPED_RULES.rulesVersion).toMatch(
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/,
    );
  });

  it('git-rebase and delete-wildcard default off, all others on', () => {
    const off = SHIPPED_RULES.rules.filter((r) => !r.default).map((r) => r.id);
    expect(off.sort()).toEqual(['delete-wildcard', 'git-rebase']);
  });

  it('push-protected-branch and pr-block are hard-block, the rest hold', () => {
    const hard = SHIPPED_RULES.rules.filter((r) => r.kind === 'hard-block').map((r) => r.id);
    expect(hard.sort()).toEqual(['pr-block', 'push-protected-branch']);
  });

  it("every rule has a non-empty title and plain text; every hard-block rule has a nextStep; for every hold rule composeParkReason starts with PARK_REASON and contains the rule's plain text", () => {
    for (const rule of SHIPPED_RULES.rules) {
      expect(rule.title.trim(), rule.id).not.toBe('');
      expect(rule.plain.trim(), rule.id).not.toBe('');
      if (rule.kind === 'hard-block') {
        expect(rule.nextStep?.trim(), rule.id).toBeTruthy();
        continue;
      }
      const reason = composeParkReason(holdAnalysis(rule), null);
      expect(reason.startsWith(PARK_REASON), rule.id).toBe(true);
      expect(reason, rule.id).toContain(rule.plain);
    }
  });

  it('the next steps are the spec texts: protected branch and the M1 PR reason', () => {
    const byId = new Map(SHIPPED_RULES.rules.map((r) => [r.id, r]));
    expect(byId.get('push-protected-branch')?.nextStep).toBe(
      'Push your own branch instead: `git push -u origin <branch>`.',
    );
    expect(byId.get('pr-block')?.nextStep).toBe(PR_BLOCK_REASON);
    expect(SHIPPED_RULES.reasons.pr).toBe(PR_BLOCK_REASON);
    expect(SHIPPED_RULES.reasons.protectedBranch).toBe(byId.get('push-protected-branch')?.nextStep);
  });

  it('lists the shell-init forms, regenerable folders and PR tool names of the spec', () => {
    expect(SHIPPED_RULES.shellInitAllow).toEqual({
      version: 1,
      forms: ['eval "$(ssh-agent -s)"', 'eval "$(fnm env)"', 'eval "$(brew shellenv)"'],
    });
    expect(SHIPPED_RULES.regenerableFolders).toEqual([
      'node_modules',
      'dist',
      'build',
      '.next',
      'coverage',
      'target',
    ]);
    expect(SHIPPED_RULES.prToolNames).toEqual([
      'mcp__*__create_pull_request',
      'mcp__*__merge_pull_request',
      'mcp__*__create_merge_request',
      'mcp__*__merge_merge_request',
      // Code review M8: variants such as create_pull_request_with_copilot.
      'mcp__*__create_pull_request_with_*',
      'mcp__*__merge_pull_request_with_*',
      'mcp__*__create_merge_request_with_*',
      'mcp__*__merge_merge_request_with_*',
    ]);
  });

  it('the schema refuses an unknown clause key, an unknown trigger and a bad kind', () => {
    const file = structuredClone(rulesJson) as { rules: Record<string, unknown>[] };
    const bad = (mutate: (rule: Record<string, unknown>) => void): void => {
      const copy = structuredClone(file);
      const first = copy.rules[0];
      if (first === undefined) throw new Error('no rule');
      mutate(first);
      expect(() => parseRuleFile(copy)).toThrow();
    };
    bad((r) => {
      r.match = [{ program: ['git'], sub: ['reset'], whenever: [] }];
    });
    bad((r) => {
      r.match = [{ program: ['git'], when: [{ flagz: ['-f'] }] }];
    });
    bad((r) => {
      r.kind = 'block';
    });
    bad((r) => {
      r.match = [{ special: 'no-such-check' }];
    });
    expect(() => parseRuleFile(file)).not.toThrow();
  });
});
