// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaseView } from '../../shared/api-types';
import type { CaseKind } from '../../shared/cases';
import { caseFixture } from '../test-helpers/case-fixtures';
import { ThenStrip } from './ThenStrip';

afterEach(cleanup);

function item(id: string, kind: CaseKind, sessionTask: string, sessionId = id): CaseView {
  return caseFixture(kind, { id: `case-${id}`, sessionId, sessionTask });
}

describe('ThenStrip', () => {
  it('shows each item as a button with lamp, session name and kind word', () => {
    render(
      <ThenStrip
        then={[item('s2', 'danger', 'report-export'), item('s3', 'stalled', 'i18n-de')]}
        more={0}
        onSelect={vi.fn()}
      />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(2);
    const first = buttons[0];
    expect(first?.textContent).toContain('report-export');
    expect(first?.textContent).toContain('Danger');
    expect(first?.querySelector('[data-lamp="alert"], .lamp')).not.toBeNull();
    expect(buttons[1]?.textContent).toContain('i18n-de');
    expect(buttons[1]?.textContent).toContain('Stalled');
    expect(screen.getByText('Then')).toBeTruthy();
  });

  it('selects the session of the item that was clicked', () => {
    const onSelect = vi.fn();
    render(
      <ThenStrip
        then={[item('s2', 'permission', 'report-export'), item('s3', 'stalled', 'i18n-de')]}
        more={0}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /i18n-de/ }));
    expect(onSelect).toHaveBeenCalledWith('s3');
  });

  it('never shows more than three items', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((id) => item(id, 'permission', `task-${id}`));
    render(<ThenStrip then={many} more={0} onSelect={vi.fn()} />);
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });

  it('says the rest in one sentence', () => {
    const { rerender } = render(
      <ThenStrip then={[item('s2', 'permission', 'report-export')]} more={2} onSelect={vi.fn()} />,
    );
    expect(screen.getByText('and 2 more in the inbox')).toBeTruthy();
    rerender(
      <ThenStrip then={[item('s2', 'permission', 'report-export')]} more={1} onSelect={vi.fn()} />,
    );
    expect(screen.getByText('and 1 more in the inbox')).toBeTruthy();
    rerender(
      <ThenStrip then={[item('s2', 'permission', 'report-export')]} more={0} onSelect={vi.fn()} />,
    );
    expect(screen.queryByText(/more in the inbox/)).toBeNull();
  });

  it('shows nothing when nothing else waits', () => {
    const { container } = render(<ThenStrip then={[]} more={0} onSelect={vi.fn()} />);
    expect(container.firstChild).toBeNull();
    expect(within(container).queryByText('Then')).toBeNull();
  });
});
