import { describe, expect, it } from 'vitest';
import type { CaseState } from '../../shared/cases';
import { createCaseMemories, MAX_ASKERS, type Asker } from './case-memory';

const asker = (deadlineAt = '2026-12-01T09:09:30.000Z'): Asker => ({
  via: 'helper',
  toolUseId: null,
  deadlineAt,
});

describe('case memory (C2, X5)', () => {
  it('keeps at most MAX_ASKERS askers per case and drops the oldest', () => {
    const memory = createCaseMemories();
    for (let i = 0; i < 50; i++) memory.addAsker('c1', `n${String(i)}`, asker());
    const askers = [...(memory.get('c1')?.askers.keys() ?? [])];
    expect(MAX_ASKERS).toBe(8);
    expect(askers).toHaveLength(MAX_ASKERS);
    expect(askers[0]).toBe('n42');
    expect(askers.at(-1)).toBe('n49');
  });

  it('a closed-elsewhere case keeps its memory while an asker waits for the answer (Z2)', () => {
    const memory = createCaseMemories();
    memory.set('c1', {
      text: 'npm publish',
      input: undefined,
      decision: null,
      askers: new Map([['n1', asker()]]),
    });
    memory.prune('c1', 'closed-elsewhere');
    expect(memory.get('c1')?.askers.has('n1')).toBe(true);
    expect(memory.get('c1')?.text).toBe('npm publish');
    // Answered: the text goes, the answered asker stays for a repeated poll (Z5).
    const waiting = memory.get('c1')?.askers.get('n1');
    if (waiting) waiting.answer = { status: 'closed' };
    memory.prune('c1', 'closed-elsewhere');
    expect(memory.get('c1')?.text).toBeNull();
    expect(memory.get('c1')?.askers.get('n1')?.answer).toEqual({ status: 'closed' });
    // Past its deadline the asker goes, and with it the entry.
    memory.pruneAll(() => 'closed-elsewhere', new Date('2026-12-01T10:00:00.000Z'));
    expect(memory.size()).toBe(0);
  });

  it('pruneAll names the cases whose memory changed, so their view can be published again', () => {
    const memory = createCaseMemories();
    const answered = asker();
    answered.answer = { status: 'closed' };
    memory.set('shown', {
      text: 'git push --force',
      input: {},
      decision: null,
      askers: new Map([['n1', answered]]),
    });
    memory.set('empty', { text: null, input: undefined, decision: null, askers: new Map() });
    memory.set('open', {
      text: 'npm test',
      input: {},
      decision: null,
      askers: new Map([['n2', asker()]]),
    });
    const states: Record<string, CaseState> = {
      shown: 'closed-elsewhere',
      empty: 'closed-elsewhere',
      open: 'open',
    };
    const before = new Date('2026-12-01T09:00:00.000Z');
    expect(memory.pruneAll((id) => states[id], before)).toEqual(['shown']);
    // Nothing changes on the next sweep, so nothing is named.
    expect(memory.pruneAll((id) => states[id], before)).toEqual([]);
    // The asker of the open case goes past its deadline: its view (the deadline) changes.
    const after = new Date('2026-12-01T10:00:00.000Z');
    expect(memory.pruneAll((id) => states[id], after).sort()).toEqual(['open', 'shown']);
  });

  it('a closed-elsewhere or unknown case drops everything', () => {
    const memory = createCaseMemories();
    memory.set('c1', { text: 'x', input: {}, decision: null, askers: new Map() });
    memory.set('c2', { text: 'x', input: {}, decision: null, askers: new Map() });
    memory.prune('c1', 'closed-elsewhere');
    memory.prune('c2', undefined);
    expect(memory.size()).toBe(0);
  });

  it('a decided case keeps text while an asker waits, then only the decision', () => {
    const memory = createCaseMemories();
    const decision = { kind: 'deny' as const, note: 'Not now.', stop: false };
    memory.set('c1', {
      text: 'git push --force',
      input: { command: 'git push --force' },
      decision,
      askers: new Map([['n1', asker()]]),
    });
    memory.prune('c1', 'decided');
    expect(memory.get('c1')?.text).toBe('git push --force');
    memory.get('c1')?.askers.delete('n1');
    memory.prune('c1', 'decided');
    expect(memory.get('c1')).toEqual({ text: null, input: undefined, decision, askers: new Map() });
    // Open and parked cases keep everything.
    memory.set('c2', {
      text: 'x',
      input: {},
      decision: null,
      blast: 'pending',
      askers: new Map(),
    });
    memory.prune('c2', 'open');
    memory.prune('c2', 'parked');
    expect(memory.get('c2')?.text).toBe('x');
    expect(memory.get('c2')?.blast).toBe('pending');

    // Blast (both 'pending' and resolved BlastResult) is cleared on final prune.
    memory.set('c3', {
      text: 'rm -rf ../acme-web',
      input: { command: 'rm -rf ../acme-web' },
      decision,
      blast: {
        summary: 'Deletes outside worktree.',
        lines: [],
        labels: ['outside-worktree'],
        commandShown: 'rm -rf ../acme-web',
        hiddenNote: null,
        whyMissing: null,
      },
      askers: new Map(),
    });
    memory.prune('c3', 'decided');
    expect(memory.get('c3')?.blast).toBeUndefined();
    expect(memory.get('c3')).toEqual({ text: null, input: undefined, decision, askers: new Map() });
  });

  it('pruneAll drops askers past their deadline and stays bounded over many cases and re-sends', () => {
    const memory = createCaseMemories();
    const states = new Map<string, CaseState>();
    const now = new Date('2026-12-01T10:00:00.000Z');
    for (let i = 0; i < 500; i++) {
      const caseId = `c${String(i)}`;
      for (let j = 0; j < 30; j++) {
        memory.addAsker(caseId, `n${String(j)}`, asker('2026-12-01T09:59:00.000Z'));
      }
      memory.of(caseId).text = 'git push --force';
      // Half end elsewhere; the other half are decided without a decision kept (no deny window).
      states.set(caseId, i % 2 === 0 ? 'closed-elsewhere' : 'decided');
    }
    memory.pruneAll((caseId) => states.get(caseId), now);
    expect(memory.size()).toBe(0);
  });
});
