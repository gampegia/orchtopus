import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../shared/hash';
import { HttpError } from '../api/router';
import { openStore, readEvents, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { createRuleStore, WHOLE_TOOL_REFUSAL } from './rules';

let temp: TempDir;
let store: Store;
let ms: number;
const clock = () => new Date(ms);
const checkRule = () => Promise.resolve(null);

const PROJECT = 'acme-app';
const OTHER_PROJECT = 'acme-web';
const CTX = {
  cwd: 'C:\\work\\acme-app',
  worktree: 'C:\\work\\acme-app',
  projectId: PROJECT,
};

beforeEach(() => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
  ms = Date.UTC(2026, 11, 1, 9, 0, 0);
});

afterEach(() => {
  store.close();
  temp.remove();
});

describe('createRuleStore', () => {
  it('refusal rejects empty, whitespace, NUL, secret-shaped rules immediately without calling checkRule', async () => {
    const check = vi.fn(() => Promise.resolve(null));
    const rules = createRuleStore({ store, clock, checkRule: check });
    const secret = ['ghp', '_', 'a'.repeat(36)].join('');

    const cases = [
      ['', 'The rule cannot be empty.'],
      ['   ', 'The rule cannot be empty.'],
      ['Bash(echo \0)', 'The rule cannot contain a NUL character.'],
      [
        `Bash(curl -H "Authorization: Bearer ${secret}")`,
        'The rule contains a secret-shaped value.',
      ],
    ] as const;
    for (const [bad, expected] of cases) {
      expect(await rules.refusal(bad, CTX)).toBe(expected);
    }
    expect(check).not.toHaveBeenCalled();

    expect(await rules.refusal('Bash(npm test)', CTX)).toBeNull();
    expect(check).toHaveBeenCalledWith('Bash(npm test)', CTX);
  });

  it('refuses a whole tool: a bare tool name or a content of only * or :* (S1)', async () => {
    const check = vi.fn(() => Promise.resolve(null));
    const rules = createRuleStore({ store, clock, checkRule: check });
    for (const bad of [
      'Bash',
      'Edit',
      'Bash(*)',
      'Bash(:*)',
      'Bash( * )',
      'Bash()',
      'Bash(**)',
      'Bash(* *)',
      'Bash(*:*)',
    ]) {
      expect(await rules.refusal(bad, CTX)).toBe(WHOLE_TOOL_REFUSAL);
      expect(() => rules.add(PROJECT, bad, 'case-1')).toThrow(WHOLE_TOOL_REFUSAL);
    }
    expect(check).not.toHaveBeenCalled();
    expect(readEvents(store.db)).toHaveLength(0);
    expect(await rules.refusal('Bash(npm test:*)', CTX)).toBeNull();
  });

  it('refusal delegates to checkRule and returns its reason', async () => {
    const rules = createRuleStore({
      store,
      clock,
      checkRule: (rule) =>
        Promise.resolve(rule.includes('git push') ? 'Matches a dangerous command.' : null),
    });
    expect(await rules.refusal('Bash(git push:*)', CTX)).toBe('Matches a dangerous command.');
    expect(await rules.refusal('Bash(npm test)', CTX)).toBeNull();
  });

  it('add refuses invalid or secret-shaped rules with 422 and logs nothing', () => {
    const rules = createRuleStore({ store, clock, checkRule });
    const secret = ['sk-ant', '-', 'x'.repeat(24)].join('');
    const cases = [
      ['', 'The rule cannot be empty.'],
      ['  ', 'The rule cannot be empty.'],
      ['Bash(a\0b)', 'The rule cannot contain a NUL character.'],
      [`Bash(TOKEN=${secret})`, 'The rule contains a secret-shaped value.'],
    ] as const;
    for (const [bad, message] of cases) {
      let caught: unknown;
      try {
        rules.add(PROJECT, bad, 'case-1');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect(caught).toMatchObject({ status: 422, message, field: 'decision' });
    }
    expect(readEvents(store.db)).toHaveLength(0);
  });

  it('add appends rule.added once per active (projectId, ruleText) and returns the existing active row on repeat', () => {
    const rules = createRuleStore({ store, clock, checkRule });
    const first = rules.add(PROJECT, 'Bash(npm test)', 'case-1');
    expect(first).toMatchObject({
      projectId: PROJECT,
      ruleText: 'Bash(npm test)',
      version: 1,
      removed: false,
    });
    ms += 1000;
    const second = rules.add(PROJECT, 'Bash(npm test)', 'case-2');
    expect(second).toEqual(first);
    expect(readEvents(store.db).filter((e) => e.type === 'rule.added')).toHaveLength(1);

    // Same rule text in another project gets its own rule row.
    const other = rules.add(OTHER_PROJECT, 'Bash(npm test)', 'case-3');
    expect(other.id).not.toBe(first.id);
    expect(rules.listForProject(PROJECT)).toEqual(['Bash(npm test)']);
    expect(rules.listForProject(OTHER_PROJECT)).toEqual(['Bash(npm test)']);
  });

  it('remove appends rule.removed if active and listForProject returns active rules only', () => {
    const rules = createRuleStore({ store, clock, checkRule });
    const a = rules.add(PROJECT, 'Bash(npm test)', 'case-1');
    ms += 1000;
    const b = rules.add(PROJECT, 'Bash(npm run lint)', 'case-2');
    expect(rules.listForProject(PROJECT)).toEqual(['Bash(npm test)', 'Bash(npm run lint)']);

    rules.remove(a.id);
    expect(rules.listForProject(PROJECT)).toEqual(['Bash(npm run lint)']);
    expect(readEvents(store.db).filter((e) => e.type === 'rule.removed')).toHaveLength(1);

    // Removing again or removing an unknown id is a no-op.
    rules.remove(a.id);
    rules.remove(sha256Hex('missing'));
    expect(readEvents(store.db).filter((e) => e.type === 'rule.removed')).toHaveLength(1);

    // Re-adding a removed rule creates a new active rule.
    ms += 1000;
    const a2 = rules.add(PROJECT, 'Bash(npm test)', 'case-3');
    expect(a2.id).not.toBe(a.id);
    expect(rules.listForProject(PROJECT)).toEqual([b.ruleText, 'Bash(npm test)']);
  });
});
