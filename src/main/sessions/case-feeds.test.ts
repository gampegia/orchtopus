import { describe, expect, it } from 'vitest';
import type { CaseView, InboxView } from '../../shared/api-types';
import type { CaseKind, CaseState, Decision } from '../../shared/cases';
import { connectCaseFeeds } from './case-feeds';

function view(
  id: string,
  kind: CaseKind,
  state: CaseState,
  sessionId = 'upload-fix',
): Pick<CaseView, 'id' | 'sessionId' | 'kind' | 'state'> {
  return { id, sessionId, kind, state };
}

function harness(initial: Pick<CaseView, 'id' | 'sessionId' | 'kind' | 'state'>[] = []) {
  const listeners = new Set<(c: CaseView) => void>();
  const decisions = new Map<string, Decision['kind']>();
  const blocking: [string, number][] = [];
  const allowed: string[] = [];
  const unsubscribe = connectCaseFeeds({
    cases: {
      onChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      inbox: () => ({ needsYou: initial }) as unknown as InboxView,
    },
    decisionOf: (id) => decisions.get(id) ?? null,
    stall: { onBlockingCases: (s, n) => blocking.push([s, n]) },
    paused: { onPermissionAllowed: (s) => allowed.push(s) },
  });
  return {
    blocking,
    allowed,
    decisions,
    unsubscribe,
    listeners,
    emit: (v: Pick<CaseView, 'id' | 'sessionId' | 'kind' | 'state'>) => {
      for (const fn of listeners) fn(v as CaseView);
    },
  };
}

describe('connectCaseFeeds', () => {
  it('counts open permission, question and danger cases per session', () => {
    const h = harness();
    h.emit(view('c1', 'permission', 'open'));
    h.emit(view('c2', 'danger', 'open'));
    h.emit(view('c3', 'question', 'open', 'report-export'));
    expect(h.blocking).toEqual([
      ['upload-fix', 1],
      ['upload-fix', 2],
      ['report-export', 1],
    ]);
  });

  it('does not count auto-block, auto-paused, stalled or a repeated view of the same case', () => {
    const h = harness();
    h.emit(view('a', 'auto-block', 'open'));
    h.emit(view('p', 'auto-paused', 'open'));
    h.emit(view('s', 'stalled', 'open'));
    h.emit(view('c1', 'permission', 'open'));
    h.emit(view('c1', 'permission', 'open'));
    expect(h.blocking).toEqual([['upload-fix', 1]]);
  });

  it('drops a case that is decided, closed elsewhere or parked', () => {
    const h = harness();
    h.emit(view('c1', 'permission', 'open'));
    h.emit(view('c2', 'danger', 'open'));
    h.emit(view('c1', 'permission', 'closed-elsewhere'));
    h.emit(view('c2', 'danger', 'parked'));
    expect(h.blocking).toEqual([
      ['upload-fix', 1],
      ['upload-fix', 2],
      ['upload-fix', 1],
      ['upload-fix', 0],
    ]);
  });

  it('seeds from the open cases of the inbox', () => {
    const h = harness([
      view('c1', 'permission', 'open'),
      view('s', 'stalled', 'open'),
      view('c2', 'question', 'parked'),
    ]);
    expect(h.blocking).toEqual([['upload-fix', 1]]);
    h.emit(view('c1', 'permission', 'decided'));
    expect(h.blocking.at(-1)).toEqual(['upload-fix', 0]);
  });

  it('an allowed permission or danger case reports once; a deny or other kind does not', () => {
    const h = harness();
    h.decisions.set('c1', 'allow');
    h.decisions.set('c2', 'deny');
    h.decisions.set('c3', 'allow-always');
    h.decisions.set('c4', 'dismiss');
    h.decisions.set('c5', 'allow');
    h.emit(view('c1', 'permission', 'decided'));
    h.emit(view('c1', 'permission', 'decided'));
    h.emit(view('c2', 'permission', 'decided'));
    h.emit(view('c3', 'permission', 'decided', 'report-export'));
    h.emit(view('c4', 'auto-block', 'decided'));
    h.emit(view('c5', 'danger', 'decided'));
    expect(h.allowed).toEqual(['upload-fix', 'report-export', 'upload-fix']);
  });

  it('does not report an open case or a decided one without a stored decision', () => {
    const h = harness();
    h.decisions.set('c1', 'allow');
    h.emit(view('c1', 'permission', 'open'));
    h.emit(view('c9', 'permission', 'decided'));
    expect(h.allowed).toEqual([]);
  });

  it('stops listening after the returned function is called', () => {
    const h = harness();
    h.unsubscribe();
    h.emit(view('c1', 'permission', 'open'));
    expect(h.blocking).toEqual([]);
  });
});
