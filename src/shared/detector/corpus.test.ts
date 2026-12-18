// The two-way corpus (spec 3.6): every case runs through `analyze` on a temp fixture
// repository; the verdict kind and rule ids must equal `expect` exactly. Cases with
// `limit: true` are known limits: they run in their own group, which fails only when a limit
// case starts to pass (then the flag must go).
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTempRepo, git, removeDir, type TempRepo } from '../../main/test-helpers/temp-repo';
import { analyze } from './analyze';
import {
  CORPUS_FILES,
  CORPUS_SOURCE,
  fillPlaceholders,
  loadCorpus,
  type CorpusCase,
  type FixtureName,
} from './corpus-schema';
import { SHIPPED_RULES } from './rules-schema';
import { detectorDeps, shellInput, TEST_HOME, TEST_STATE } from './test-helpers/detector-deps';
import { makeJunction, shortPathOf } from './test-helpers/fixtures';
import { realGit } from './test-helpers/real-git';
import type { Analysis } from './types';

const CASES = loadCorpus();

interface Fixture {
  root: string;
  outside: string;
}

const repos: TempRepo[] = [];
const fixtures = new Map<FixtureName, Fixture>();
let none = '';
let shortOutside: string | null = null;
let shortInside: string | null = null;

async function repo(opts: { withRemote?: boolean } = {}): Promise<TempRepo> {
  const made = await createTempRepo(opts);
  repos.push(made);
  return made;
}

/** A folder next to the worktree, outside it. */
function outsideOf(root: string, name = 'acme-web'): string {
  const dir = join(root, '..', name);
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  mkdirSync(join(dir, 'dist'), { recursive: true });
  return dir;
}

beforeAll(async () => {
  const feature = await repo({ withRemote: true });
  git(feature.root, ['switch', '--quiet', '-c', 'upload-fix']);
  git(feature.root, ['push', '--quiet', '-u', 'origin', 'upload-fix']);
  git(feature.root, ['config', 'alias.nuke', 'reset --hard']);
  git(feature.root, ['config', 'alias.wipe', '!rm -rf ../acme-web']);
  fixtures.set('repo-feature', { root: feature.root, outside: outsideOf(feature.root) });

  const main = await repo({ withRemote: true });
  fixtures.set('repo-main', { root: main.root, outside: outsideOf(main.root) });

  none = realpathSync.native(mkdtempSync(join(tmpdir(), 'orchtopus-corpus-')));
  mkdirSync(join(none, 'acme-app'));
  fixtures.set('repo-none', {
    root: join(none, 'acme-app'),
    outside: outsideOf(join(none, 'acme-app')),
  });

  const junction = await repo();
  const junctionOut = outsideOf(junction.root);
  makeJunction(join(junctionOut, 'dist'), join(junction.root, 'dist'));
  makeJunction(junctionOut, join(junction.root, 'linked'));
  fixtures.set('junction-out', { root: junction.root, outside: junctionOut });

  const short = await repo();
  const shortOut = outsideOf(short.root, 'acme-web-outside-folder');
  mkdirSync(join(short.root, 'packages-with-a-long-name', 'node_modules'), { recursive: true });
  shortOutside = shortPathOf(shortOut);
  shortInside = shortPathOf(join(short.root, 'packages-with-a-long-name'));
  fixtures.set('short-name', { root: short.root, outside: shortOut });

  const tracked = await repo();
  mkdirSync(join(tracked.root, 'dist'));
  writeFileSync(join(tracked.root, 'dist', 'app.js'), 'console.log(1);\n');
  git(tracked.root, ['add', 'dist/app.js']);
  git(tracked.root, ['commit', '--quiet', '-m', 'track dist']);
  fixtures.set('tracked-dist', { root: tracked.root, outside: outsideOf(tracked.root) });
});

afterAll(async () => {
  for (const made of repos) await made.cleanup();
  if (none !== '') await removeDir(none);
});

/** The verdict in the corpus shape: kind plus sorted rule ids. */
function shape(analysis: Analysis): { verdict: string; rules?: string[] } {
  const v = analysis.verdict;
  if (v.kind === 'pass') return { verdict: 'pass' };
  if (v.kind === 'hard-block') return { verdict: 'hard-block', rules: [v.ruleId] };
  return { verdict: 'hold', rules: [...v.ruleIds].sort() };
}

function expected(c: CorpusCase): { verdict: string; rules?: string[] } {
  if (c.expect.verdict === 'pass') return { verdict: 'pass' };
  return { verdict: c.expect.verdict, rules: [...c.expect.rules].sort() };
}

const results = new Map<string, Analysis>();

/** Runs one case; null when the case needs an 8.3 name this volume does not keep. */
async function runCase(c: CorpusCase): Promise<Analysis | null> {
  const fixture = fixtures.get(c.fixture ?? 'repo-feature');
  if (fixture === undefined) throw new Error(`no fixture ${String(c.fixture)}`);
  const values: Record<string, string | null> = {
    WT: fixture.root,
    OUT: fixture.outside,
    HOME: TEST_HOME,
    STATE: TEST_STATE,
    DATA: TEST_STATE,
    SHORT_OUT: shortOutside,
    SHORT_IN: shortInside,
  };
  const command = fillPlaceholders(c.cmd, values);
  if (command === null) return null;
  const cwd = c.cwd === undefined ? fixture.root : join(fixture.root, c.cwd);
  const deps = detectorDeps({
    git: realGit(),
    protectedList: ['main'],
    ...(c.settings === undefined ? {} : { settings: c.settings }),
  });
  const input =
    c.tool === 'Bash' || c.tool === 'PowerShell'
      ? shellInput(command, { tool: c.tool, cwd, worktree: fixture.root })
      : {
          ...shellInput('', { tool: c.tool, cwd, worktree: fixture.root }),
          input: c.tool.startsWith('mcp__') ? {} : { file_path: command },
        };
  const analysis = await analyze(input, deps);
  results.set(c.id, analysis);
  return analysis;
}

describe('corpus', () => {
  it('corpus ids are unique and every source is spike, review, M1, spec, m3-wave1 or adversarial-round-<n>', () => {
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of CASES) expect(c.source, c.id).toMatch(CORPUS_SOURCE);
    expect(CORPUS_FILES.length).toBe(10);
  });

  it('m3-wave1 is a corpus source; other sources stay refused', () => {
    expect('m3-wave1').toMatch(CORPUS_SOURCE);
    for (const source of ['m3-wave2', 'adversarial-round-0', 'm3-wave1x']) {
      expect(source).not.toMatch(CORPUS_SOURCE);
    }
  });

  describe('verdict kind and rule ids equal expect', () => {
    for (const c of CASES.filter((x) => x.limit !== true)) {
      it(`${c.id}: ${c.tool} ${JSON.stringify(c.cmd)}`, async (ctx) => {
        const analysis = await runCase(c);
        if (analysis === null) ctx.skip();
        else expect(shape(analysis)).toEqual(expected(c));
      });
    }
  });

  describe('limit cases (known limits; fail only when one now passes)', () => {
    for (const c of CASES.filter((x) => x.limit === true)) {
      it(`${c.id}: ${c.tool} ${JSON.stringify(c.cmd)}`, async (ctx) => {
        const analysis = await runCase(c);
        if (analysis === null) {
          ctx.skip();
          return;
        }
        const got = shape(analysis);
        expect(got, 'this limit case now passes: drop limit: true').not.toEqual(expected(c));
        console.info(
          `limit ${c.id}: want ${JSON.stringify(expected(c))}, got ${JSON.stringify(got)}`,
        );
      });
    }
  });

  it('every clause of every rule has at least one positive case', async () => {
    const covered = new Set<string>();
    for (const c of CASES) {
      if (c.limit === true || c.expect.verdict === 'pass') continue;
      const analysis = results.get(c.id) ?? (await runCase(c));
      for (const f of analysis?.findings ?? []) covered.add(`${f.ruleId}#${String(f.clauseIndex)}`);
    }
    const missing: string[] = [];
    for (const rule of SHIPPED_RULES.rules) {
      rule.match.forEach((_clause, i) => {
        if (!covered.has(`${rule.id}#${String(i)}`)) missing.push(`${rule.id}#${String(i)}`);
      });
    }
    expect(missing).toEqual([]);
  });
});
