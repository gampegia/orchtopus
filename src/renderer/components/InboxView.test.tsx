// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaseView, NoticeView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { buildInbox } from '../cases/inbox';
import type { CaseActions } from '../cases/case-actions';
import { caseFixture, FIXTURE_NOW } from '../test-helpers/case-fixtures';
import { InboxView } from './InboxView';

afterEach(cleanup);

const ok = Promise.resolve({ ok: true as const });
const actions: CaseActions = {
  decide: vi.fn(() => ok),
  sendAgain: vi.fn(() => ok),
  openTerminal: vi.fn(),
  stopSession: vi.fn(() => ok),
};

function at(minutes: number): string {
  return new Date(FIXTURE_NOW + minutes * 60_000).toISOString();
}

function live(id: string, kind: CaseKind, sessionTask: string, minutes: number): CaseView {
  return caseFixture(kind, {
    id,
    sessionId: `session-${sessionTask}`,
    sessionTask,
    openedAt: at(-minutes),
  });
}

function final(id: string, closedMinutes: number, overrides: Partial<CaseView> = {}): CaseView {
  return caseFixture('permission', {
    id,
    sessionTask: 'image-resize',
    state: 'decided',
    counted: false,
    closedAt: at(closedMinutes),
    closedText: 'Answered in the terminal',
    ...overrides,
  });
}

const NOTICE: NoticeView = {
  id: 'notice-1',
  kind: 'integrity',
  at: at(-2),
  text: 'A guard file changed and was restored',
};

const needsYouCases = [
  live('danger-1', 'danger', 'upload-fix', 4),
  live('perm-1', 'permission', 'report-export', 1),
  live('stalled-1', 'stalled', 'i18n-de', 12),
];

function renderInbox(
  cases: readonly CaseView[],
  options: {
    notices?: NoticeView[];
    selectedId?: string | null;
    onSelect?: (id: string) => void;
  } = {},
) {
  return render(
    <InboxView
      data={buildInbox(cases, options.notices ?? [], null)}
      selectedId={options.selectedId ?? null}
      onSelect={options.onSelect ?? vi.fn()}
      actions={actions}
      now={FIXTURE_NOW}
    />,
  );
}

const region = (name: RegExp | string): HTMLElement => screen.getByRole('region', { name });

describe('sections', () => {
  // The app sends counted false for an auto-paused case; the fixture counts by default.
  const paused = { ...live('paused-1', 'auto-paused', 'changelog', 20), counted: false };
  const cases = [...needsYouCases, paused, final('final-1', -5)];

  it('shows Needs you with its count, For your information and Recent', () => {
    renderInbox(cases);
    expect(screen.getByRole('heading', { name: 'Needs you · 3' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'For your information' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Recent' })).toBeTruthy();
  });

  it('orders the needs-you rows: danger, permission, stalled', () => {
    renderInbox(cases);
    const rows = within(region(/Needs you/)).getAllByRole('option');
    expect(rows.map((row) => row.getAttribute('data-case-id'))).toEqual([
      'danger-1',
      'perm-1',
      'stalled-1',
    ]);
    expect(rows[0]?.textContent).toContain('Danger');
    expect(rows[0]?.textContent).toContain('upload-fix');
    expect(rows[0]?.textContent).toContain('4 min');
  });

  it('shows red notices first under Needs you, with a word', () => {
    renderInbox(cases, { notices: [NOTICE] });
    const needs = region(/Needs you/);
    // The number counts cases, as the Inbox badge does; the notice is listed but not counted.
    expect(screen.getByRole('heading', { name: 'Needs you · 3' })).toBeTruthy();
    const notice = within(needs).getAllByRole('listitem')[0];
    expect(notice?.textContent).toContain('Integrity changed');
    expect(notice?.textContent).toContain('A guard file changed and was restored');
    const firstRow = within(needs).getAllByRole('option')[0];
    expect(
      (notice as Node).compareDocumentPosition(firstRow as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows a plain line when nothing waits and nothing is recent', () => {
    renderInbox([]);
    expect(screen.getByText('Nothing needs you')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Needs you/ })).toBeNull();
  });
});

describe('recent', () => {
  it('holds at most 50 final cases, newest first, each with its closed text', () => {
    const many = Array.from({ length: 60 }, (_, index) => final(`final-${String(index)}`, index));
    renderInbox(many);
    const rows = within(region('Recent')).getAllByRole('option');
    expect(rows).toHaveLength(50);
    expect(rows[0]?.getAttribute('data-case-id')).toBe('final-59');
    expect(rows[49]?.getAttribute('data-case-id')).toBe('final-10');
    expect(rows[0]?.textContent).toContain('Answered in the terminal');
  });

  it('falls back to Answered or Closed elsewhere when a case has no closed text', () => {
    renderInbox([
      final('a', 2, { closedText: null }),
      final('b', 1, { closedText: null, state: 'closed-elsewhere' }),
    ]);
    const rows = within(region('Recent')).getAllByRole('option');
    // Newest first: "a" closed at +2 min, "b" at +1 min.
    expect(rows[0]?.textContent).toContain('Answered');
    expect(rows[1]?.textContent).toContain('Closed elsewhere');
  });
});

/** The view with its own selection state, as the inbox screen holds it in the store. */
function Controlled(props: { cases: readonly CaseView[]; first: string | null }) {
  const [selected, setSelected] = useState<string | null>(props.first);
  return (
    <InboxView
      data={buildInbox(props.cases, [], null)}
      selectedId={selected}
      onSelect={setSelected}
      actions={actions}
      now={FIXTURE_NOW}
    />
  );
}

const selectedRow = (): HTMLElement =>
  screen.getAllByRole('option').find((row) => row.getAttribute('aria-selected') === 'true') ??
  document.body;

describe('selection', () => {
  it('moves with the arrow keys, across sections', () => {
    const cases = [...needsYouCases, final('final-1', -5)];
    render(<Controlled cases={cases} first="danger-1" />);
    expect(selectedRow().getAttribute('data-case-id')).toBe('danger-1');
    selectedRow().focus();
    fireEvent.keyDown(selectedRow(), { key: 'ArrowDown' });
    expect(selectedRow().getAttribute('data-case-id')).toBe('perm-1');
    expect(document.activeElement).toBe(selectedRow());
    fireEvent.keyDown(selectedRow(), { key: 'ArrowDown' });
    fireEvent.keyDown(selectedRow(), { key: 'ArrowDown' });
    expect(selectedRow().getAttribute('data-case-id')).toBe('final-1');
    fireEvent.keyDown(selectedRow(), { key: 'ArrowDown' });
    expect(selectedRow().getAttribute('data-case-id')).toBe('final-1');
    fireEvent.keyDown(selectedRow(), { key: 'ArrowUp' });
    expect(selectedRow().getAttribute('data-case-id')).toBe('stalled-1');
  });

  it('selects the row that was clicked', () => {
    const onSelect = vi.fn();
    renderInbox(needsYouCases, { selectedId: 'danger-1', onSelect });
    fireEvent.click(screen.getByRole('option', { name: /report-export/ }));
    expect(onSelect).toHaveBeenCalledWith('perm-1');
  });

  it('shows the selected case read-only when it is final', () => {
    renderInbox([...needsYouCases, final('final-1', -5)], { selectedId: 'final-1' });
    const card = screen.getByRole('article');
    expect(within(card).getByText('Answered in the terminal')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('shows the actions of a case that still waits', () => {
    renderInbox(needsYouCases, { selectedId: 'perm-1' });
    const card = screen.getByRole('article');
    expect(within(card).getByRole('button', { name: /Allow once/ })).toBeTruthy();
  });

  it('pins the first row once when nothing was selected, so a higher-ranked case never moves it', () => {
    const first = live('perm-1', 'permission', 'report-export', 1);
    const view = render(<Controlled cases={[]} first={null} />);
    act(() => {
      view.rerender(<Controlled cases={[first]} first={null} />);
    });
    expect(selectedRow().getAttribute('data-case-id')).toBe('perm-1');
    const arrived = live('danger-2', 'danger', 'docs-site', 9);
    act(() => {
      view.rerender(<Controlled cases={[first, arrived]} first={null} />);
    });
    expect(screen.getAllByRole('option')[0]?.getAttribute('data-case-id')).toBe('danger-2');
    expect(selectedRow().getAttribute('data-case-id')).toBe('perm-1');
    expect(screen.getByRole('article').getAttribute('aria-label')).toContain('Permission');
  });

  it('pins the first row at once when the selected case drops out of Recent', () => {
    const waiting = live('perm-1', 'permission', 'report-export', 1);
    const finals = Array.from({ length: 50 }, (_, index) => final(`final-${String(index)}`, index));
    const onSelect = vi.fn();
    const view = (cases: CaseView[]) => (
      <InboxView
        data={buildInbox(cases, [], null)}
        selectedId="final-0"
        onSelect={onSelect}
        actions={actions}
        now={FIXTURE_NOW}
      />
    );
    const { rerender } = render(view([waiting, ...finals]));
    expect(onSelect).not.toHaveBeenCalled();
    // A newer final case pushes the oldest one out of the 50 rows; the first row stays perm-1,
    // so only the missing selection can make the view pin again.
    rerender(view([waiting, ...finals, final('final-new', 99)]));
    expect(onSelect).toHaveBeenCalledWith('perm-1');
  });

  it('pins the first row when the selected case is not in the list', () => {
    render(<Controlled cases={needsYouCases} first="gone-case" />);
    expect(selectedRow().getAttribute('data-case-id')).toBe('danger-1');
  });

  it('never moves the selected row when a new case arrives', () => {
    const view = render(<Controlled cases={needsYouCases} first="perm-1" />);
    expect(selectedRow().getAttribute('data-case-id')).toBe('perm-1');
    const arrived = live('danger-2', 'danger', 'docs-site', 9);
    act(() => {
      view.rerender(<Controlled cases={[...needsYouCases, arrived]} first="perm-1" />);
    });
    // The new danger case ranks first, but the selection and the card stay where they were.
    const rows = screen.getAllByRole('option');
    expect(rows[0]?.getAttribute('data-case-id')).toBe('danger-2');
    expect(selectedRow().getAttribute('data-case-id')).toBe('perm-1');
    expect(screen.getByRole('article').getAttribute('aria-label')).toContain('Permission');
  });
});
