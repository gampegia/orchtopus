// Code review I5: path checks resolve real paths synchronously on the app's main thread, so a
// slash-heavy word must not cost seconds. The worktree is this repository, so the prefixes of
// the words exist and the link walk runs on the real file system.
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from './analyze';
import { detectorDeps, shellInput } from './test-helpers/detector-deps';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const BUDGET_MS = 200;

async function timed(command: string) {
  const started = performance.now();
  const result = await analyze(shellInput(command, { worktree: ROOT }), detectorDeps());
  return { ms: performance.now() - started, verdict: result.verdict };
}

/** A base64-looking word of `length` characters with a slash every 8 characters. */
function slashy(length: number): string {
  return 'Zm9vYmF/'.repeat(Math.ceil(length / 8)).slice(0, length);
}

describe('path check budget', () => {
  it('echo <9,000-char base64> | base64 -d > out.bin finishes well under the budget', async () => {
    const { ms, verdict } = await timed(`echo ${slashy(9000)} | base64 -d > out.bin`);
    expect(verdict).toEqual({ kind: 'pass' });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('cat with a 1,200-segment word finishes well under the budget', async () => {
    const word = Array.from({ length: 1200 }, () => 'src').join('/');
    const { ms, verdict } = await timed(`cat ${word}`);
    expect(verdict).toEqual({ kind: 'pass' });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('a long word is still checked by its name: cat <deep>/.env holds', async () => {
    const word = `${Array.from({ length: 100 }, () => '.').join('/')}/.env`;
    const { ms, verdict } = await timed(`cat ${word}`);
    expect(verdict).toEqual({ kind: 'hold', ruleIds: ['secret-read'] });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('a long word that names settings is still checked by its name', async () => {
    const word = `${Array.from({ length: 100 }, () => '.').join('/')}/.claude/settings.json`;
    const { verdict } = await timed(`cp a ${word}`);
    expect(verdict).toEqual({ kind: 'hold', ruleIds: ['self-config'] });
  });
});
