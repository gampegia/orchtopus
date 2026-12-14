import { describe, expect, it } from 'vitest';
import type { CaseView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { caseFixture } from '../test-helpers/case-fixtures';
import { orderCases, splitForSession } from './order';

function at(minutes: number): string {
  return new Date(Date.parse('2026-12-01T09:00:00.000Z') + minutes * 60_000).toISOString();
}

function make(id: string, kind: CaseKind, overrides: Partial<CaseView> = {}): CaseView {
  return caseFixture(kind, { id, ...overrides });
}

const ids = (cases: readonly CaseView[]): string[] => cases.map((item) => item.id);

describe('orderCases', () => {
  it('puts danger before permission and question before auto-block before stalled before auto-paused', () => {
    const ordered = orderCases([
      make('paused', 'auto-paused'),
      make('stalled', 'stalled'),
      make('block', 'auto-block'),
      make('question', 'question'),
      make('danger', 'danger'),
    ]);
    expect(ids(ordered)).toEqual(['danger', 'question', 'block', 'stalled', 'paused']);
  });

  it('puts the longest wait first inside a kind', () => {
    const ordered = orderCases([
      make('late', 'permission', { openedAt: at(10) }),
      make('early', 'permission', { openedAt: at(1) }),
      make('middle', 'permission', { openedAt: at(5) }),
    ]);
    expect(ids(ordered)).toEqual(['early', 'middle', 'late']);
  });

  it('ranks permission and question the same, so the longer wait decides between them', () => {
    const ordered = orderCases([
      make('question', 'question', { openedAt: at(8) }),
      make('permission', 'permission', { openedAt: at(2) }),
    ]);
    expect(ids(ordered)).toEqual(['permission', 'question']);
  });

  it('does not change the list it is given', () => {
    const input = [make('b', 'stalled'), make('a', 'danger')];
    orderCases(input);
    expect(ids(input)).toEqual(['b', 'a']);
  });
});

describe('splitForSession', () => {
  const mine = 'session-1';
  const other = 'session-2';

  it('takes the first case of the selected session as the card', () => {
    const split = splitForSession(
      [
        make('other-danger', 'danger', { sessionId: other }),
        make('mine-stalled', 'stalled', { sessionId: mine }),
        make('mine-permission', 'permission', { sessionId: mine }),
      ],
      mine,
    );
    expect(split.card?.id).toBe('mine-permission');
    expect(ids(split.then)).toEqual(['other-danger', 'mine-stalled']);
    expect(split.more).toBe(0);
  });

  it('lists at most three other needs-you cases, ordered, and counts the rest', () => {
    const cases = [
      make('card', 'permission', { sessionId: mine }),
      make('p1', 'permission', { sessionId: other, openedAt: at(1) }),
      make('p2', 'permission', { sessionId: other, openedAt: at(2) }),
      make('d1', 'danger', { sessionId: other, openedAt: at(3) }),
      make('s1', 'stalled', { sessionId: other, openedAt: at(4) }),
      make('s2', 'stalled', { sessionId: other, openedAt: at(5) }),
    ];
    const split = splitForSession(cases, mine);
    expect(ids(split.then)).toEqual(['d1', 'p1', 'p2']);
    expect(split.more).toBe(2);
  });

  it('counts one remaining case as 1', () => {
    const cases = [
      make('card', 'permission', { sessionId: mine }),
      ...['a', 'b', 'c', 'd'].map((id, index) =>
        make(id, 'permission', { sessionId: other, openedAt: at(index) }),
      ),
    ];
    expect(splitForSession(cases, mine).more).toBe(1);
  });

  it('leaves out cases that do not need the user and cases that are final', () => {
    const split = splitForSession(
      [
        make('card', 'permission', { sessionId: mine }),
        make('paused', 'auto-paused', { sessionId: other, counted: false }),
        make('done', 'permission', { sessionId: other, state: 'decided', counted: false }),
        make('gone', 'permission', { sessionId: other, state: 'closed-elsewhere' }),
        make('parked', 'danger', { sessionId: other, state: 'parked' }),
      ],
      mine,
    );
    expect(ids(split.then)).toEqual(['parked']);
  });

  it('never changes the card when a case of another session arrives', () => {
    const before = [
      make('card', 'permission', { sessionId: mine, openedAt: at(5) }),
      make('older', 'permission', { sessionId: other, openedAt: at(1) }),
    ];
    const after = [...before, make('new-danger', 'danger', { sessionId: other, openedAt: at(9) })];
    expect(splitForSession(before, mine).card?.id).toBe('card');
    expect(splitForSession(after, mine).card?.id).toBe('card');
  });

  it('gives no card and a full list when the selected session has no case', () => {
    const cases = ['a', 'b', 'c', 'd'].map((id, index) =>
      make(id, 'permission', { sessionId: other, openedAt: at(index) }),
    );
    const split = splitForSession(cases, mine);
    expect(split.card).toBeNull();
    expect(ids(split.then)).toEqual(['a', 'b', 'c']);
    expect(split.more).toBe(1);
  });

  describe('with a pinned case', () => {
    const cases = [
      make('shown', 'auto-block', { sessionId: mine, openedAt: at(1) }),
      make('first', 'permission', { sessionId: mine, openedAt: at(2) }),
      make('elsewhere', 'danger', { sessionId: other, openedAt: at(3) }),
    ];

    it('keeps the pinned live case of the session as the card and lists the others in the strip', () => {
      const split = splitForSession(cases, mine, 'shown');
      expect(split.card?.id).toBe('shown');
      expect(ids(split.then)).toEqual(['elsewhere', 'first']);
    });

    it('ignores a pin that is final, of another session or unknown', () => {
      const final = make('done', 'permission', { sessionId: mine, state: 'decided' });
      expect(splitForSession([...cases, final], mine, 'done').card?.id).toBe('first');
      expect(splitForSession(cases, mine, 'elsewhere').card?.id).toBe('first');
      expect(splitForSession(cases, mine, 'nothing').card?.id).toBe('first');
      expect(splitForSession(cases, mine, null).card?.id).toBe('first');
    });
  });

  it('gives no card when no session is selected', () => {
    expect(splitForSession([make('a', 'permission')], null).card).toBeNull();
  });
});
