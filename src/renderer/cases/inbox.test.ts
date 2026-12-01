import { describe, expect, it } from 'vitest';
import type { CaseView, InboxView, NoticeView } from '../../shared/api-types';
import { caseFixture } from '../test-helpers/case-fixtures';
import { buildInbox } from './inbox';

const ids = (cases: readonly CaseView[]): string[] => cases.map((item) => item.id);

function fetchedView(overrides: Partial<InboxView>): InboxView {
  return {
    ready: true,
    count: { known: true, count: 0 },
    needsYou: [],
    fyi: [],
    recent: [],
    notices: [],
    ...overrides,
  };
}

describe('buildInbox with a fetched view', () => {
  it('fills in cases and notices the live state lacks', () => {
    const missed = caseFixture('stalled', { id: 'missed' });
    const notice: NoticeView = {
      id: 'n1',
      kind: 'integrity',
      at: '2026-12-01T09:00:00.000Z',
      text: 'x',
    };
    const data = buildInbox([], [], fetchedView({ needsYou: [missed], notices: [notice] }));
    expect(ids(data.needsYou)).toEqual(['missed']);
    expect(data.notices.map((item) => item.id)).toEqual(['n1']);
  });

  it('lets the live state win for a case in both', () => {
    const stale = caseFixture('permission', { id: 'same' });
    const live = { ...stale, state: 'decided' as const, closedAt: '2026-12-01T10:01:00.000Z' };
    const data = buildInbox([live], [], fetchedView({ needsYou: [stale] }));
    expect(ids(data.needsYou)).toEqual([]);
    expect(ids(data.recent)).toEqual(['same']);
  });

  it('puts live cases that do not count under For your information', () => {
    const paused = caseFixture('auto-paused', { id: 'paused', counted: false });
    expect(ids(buildInbox([paused], [], null).fyi)).toEqual(['paused']);
  });
});
