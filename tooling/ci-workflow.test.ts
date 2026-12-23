import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const repo = join(import.meta.dirname, '..');
const workflow = readFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'utf8');
const scripts = (
  JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;
// The one argument a CI command may carry: the shard of the process project.
const SHARD = ' -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}';
const runsIn = (text: string): string[] =>
  [...text.matchAll(/^\s*(?:-\s+)?run:\s*(.*)$/gm)].map((m) => (m[1] ?? '').trim());

// Job name -> the text of that job.
const jobs = new Map(
  workflow
    .slice(workflow.indexOf('\njobs:\n') + '\njobs:\n'.length)
    .split(/^(?= {2}[\w-]+:$)/m)
    .flatMap((text) => {
      const name = /^ {2}([\w-]+):$/m.exec(text)?.[1];
      return name === undefined ? [] : [[name, text] as const];
    }),
);
const job = (name: string): string => jobs.get(name) ?? '';
const workJobs = [...jobs.keys()].filter((name) => name !== 'checks');
// Every command except the one of the final job, which has its own tests below.
const runs = workJobs.flatMap((name) => runsIn(job(name)));
const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => m[1] ?? '');

describe('CI workflow', () => {
  it('runs only npm ci and existing npm scripts', () => {
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      if (run === 'npm ci') continue;
      const script = /^npm run ([\w:-]+)$/.exec(run.replace(SHARD, ''))?.[1];
      expect(script, run).toBeDefined();
      expect(Object.keys(scripts), run).toContain(script);
    }
  });

  it('runs every required check on windows-latest, each job after its own npm ci', () => {
    const expected = {
      static: ['npm run lint', 'npm run typecheck', 'npm run build', 'npm run audit'],
      unit: ['npm run test:unit'],
      process: [`npm run test:process${SHARD}`],
      // The bench and the native smoke need the build; the bench measures before the smokes.
      smoke: [
        'npm run build',
        'npm run bench:hook',
        'npm run smoke:native',
        'npm run smoke:packaged',
      ],
      e2e: ['npm run e2e'],
    };
    for (const [name, commands] of Object.entries(expected)) {
      expect(runsIn(job(name)), name).toEqual(['npm ci', ...commands]);
      expect(job(name), name).toMatch(/^ {4}runs-on: windows-latest$/m);
    }
    expect([...jobs.keys()]).toEqual([...Object.keys(expected), 'secret-scan', 'checks']);
  });

  it('covers every step of npm run check', () => {
    const steps = (name: string): string[] => (scripts[name] ?? '').split(' && ');
    expect(steps('check')).toEqual([
      'npm run lint',
      'npm run typecheck',
      'npm run test',
      'npm run build',
    ]);
    expect(steps('test')).toEqual([scripts['test:unit'], scripts['test:process']]);
  });

  it('runs every shard of the process project, also when one fails', () => {
    const shards = /^ {8}shard: \[(.*)\]$/m.exec(job('process'))?.[1]?.split(', ').map(Number);
    expect(shards?.length).toBeGreaterThan(0);
    expect(shards).toEqual(shards?.map((_shard, index) => index + 1));
    expect(job('process')).toMatch(/^ {6}fail-fast: false$/m);
    // job-total counts every matrix job, so it is the shard count only with one dimension.
    expect(job('process')).toMatch(/^ {6}matrix:\n {8}shard: .*\n {4}steps:$/m);
  });

  it('audits even when an earlier step failed', () => {
    expect(job('static')).toMatch(/run: npm run audit\n {8}if: success\(\) \|\| failure\(\)$/m);
  });

  it('skips no job and hides no failure', () => {
    for (const name of workJobs) expect(job(name), name).not.toMatch(/^ {4}(?:if|needs):/m);
    expect(workflow).not.toContain('continue-on-error');
  });

  describe('the final job checks', () => {
    // The step runs in bash; the script sits in single quotes, so it may hold none itself.
    const script = /^node -e '([^']+)'$/.exec(runsIn(job('checks')).join('\n'))?.[1] ?? '';

    function exitCode(needs: string): number {
      let code = 0;
      const exit = (value: number): void => {
        code = value;
      };
      runInNewContext(script, {
        process: { env: { NEEDS: needs }, exit },
        console: { log: () => undefined },
      });
      return code;
    }
    const withResult = (name: string, result: string): string =>
      JSON.stringify(
        Object.fromEntries(
          workJobs.map((other) => [
            other,
            { result: other === name ? result : 'success', outputs: {} },
          ]),
        ),
      );

    it('always runs and needs every other job', () => {
      expect(job('checks')).toMatch(/^ {4}if: always\(\)$/m);
      const needs = /^ {4}needs: \[(.*)\]$/m.exec(job('checks'))?.[1]?.split(', ');
      expect(needs).toEqual(workJobs);
      expect(job('checks')).toMatch(/^ {10}NEEDS: \$\{\{ toJSON\(needs\) \}\}$/m);
      // One step without a condition of its own.
      expect(job('checks').match(/^ {6}- /gm)).toHaveLength(1);
      expect(job('checks').match(/^\s*if:/gm)).toHaveLength(1);
    });

    it('passes when every job succeeded', () => {
      expect(script).not.toBe('');
      expect(exitCode(withResult('', ''))).toBe(0);
    });

    it.each(['failure', 'cancelled', 'skipped', ''])(
      'fails when one job ended with "%s"',
      (bad) => {
        for (const name of workJobs) expect(exitCode(withResult(name, bad)), name).toBe(1);
      },
    );

    it('fails without results', () => {
      expect(exitCode('{}')).toBe(1);
      expect(() => exitCode('')).toThrow();
    });
  });

  it('runs for pull requests and for pushes to main', () => {
    expect(workflow).toMatch(/^on:\s*\n\s+pull_request:/m);
    expect(workflow).toMatch(/push:\s*\n\s+branches:\s*\[main\]/);
  });

  it('pins every action to a major tag or a commit hash', () => {
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) {
      expect(action).toMatch(/^[\w.-]+\/[\w.-]+@(?:v\d+|[0-9a-f]{40})$/);
    }
  });

  it('pins third-party actions to a commit hash', () => {
    for (const action of uses.filter((name) => !name.startsWith('actions/'))) {
      expect(action).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('does not keep the GITHUB_TOKEN in .git/config after checkout', () => {
    // Each checkout step with the more deeply indented lines (its `with:` block) below it.
    const checkouts = [...workflow.matchAll(/uses: actions\/checkout@\S+\n((?: {8,}.*\n)*)/g)];
    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) {
      expect(checkout[1] ?? '').toMatch(/^\s+persist-credentials: false$/m);
    }
  });

  it('cancels superseded runs only for pull requests, never on main', () => {
    expect(workflow).toMatch(
      /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
    );
  });

  it('keeps permissions minimal and never uses pull_request_target', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).not.toContain('pull_request_target');
    expect(workflow).not.toMatch(/:\s*write\b/);
  });

  it('scans for secrets with gitleaks', () => {
    expect(uses.some((action) => action.startsWith('gitleaks/gitleaks-action@'))).toBe(true);
  });
});
