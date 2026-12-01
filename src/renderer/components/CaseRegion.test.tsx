// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseView, SessionView } from '../../shared/api-types';
import { initialClientState } from '../../shared/client-state';
import { setApiClientForTests, useAppStore } from '../state/store';
import { caseFixture } from '../test-helpers/case-fixtures';
import { createFakeApi } from '../test-helpers/fake-api';
import { CaseRegion } from './CaseRegion';

beforeEach(() => {
  setApiClientForTests(createFakeApi().client);
  useAppStore.setState({
    state: initialClientState(),
    selectedSessionId: 'session-1',
    selectedCaseId: null,
    shownCases: {},
  });
});

afterEach(() => {
  cleanup();
  setApiClientForTests(null);
});

function setCases(cases: CaseView[]): void {
  act(() => {
    useAppStore.setState({
      state: {
        ...initialClientState(),
        sessions: [{ id: 'session-1' }, { id: 'session-2' }] as SessionView[],
        cases,
      },
    });
  });
}

const mine = (id: string): CaseView =>
  caseFixture('permission', { id, sessionId: 'session-1', sessionTask: 'upload-fix' });
const theirs = (id: string): CaseView =>
  caseFixture('permission', { id, sessionId: 'session-2', sessionTask: 'report-export' });

describe('CaseRegion focus', () => {
  // Task 13 carry-over: the card keys need focus in the card, but the card must never take
  // focus from a place where the user is typing.
  it('focuses a new card for the selected session, but never steals focus or reacts to others', () => {
    render(<CaseRegion sessionId="session-1" />);
    expect(screen.queryByRole('article')).toBeNull();

    // A case of another session is not this region's card.
    setCases([theirs('other-1')]);
    expect(screen.queryByRole('article')).toBeNull();
    expect(document.activeElement).toBe(document.body);

    // Focus is on the body: the new card takes it.
    setCases([theirs('other-1'), mine('card-1')]);
    expect(document.activeElement).toBe(screen.getByRole('article'));

    // The user types in another field: the next card for this session keeps its hands off.
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    setCases([theirs('other-1'), mine('card-2')]);
    expect(screen.getByRole('article').getAttribute('aria-label')).toContain('Permission');
    expect(document.activeElement).toBe(field);
    field.remove();
  });
});

const cardOf = (): HTMLElement => screen.getByRole('article');

describe('CaseRegion stickiness', () => {
  it('keeps the shown card when a higher-ranked case of the same session arrives', () => {
    render(<CaseRegion sessionId="session-1" />);
    const block = caseFixture('auto-block', { id: 'block-1', sessionId: 'session-1' });
    setCases([block]);
    expect(cardOf().getAttribute('aria-label')).toContain('Blocked by auto mode');
    setCases([block, mine('perm-1')]);
    // The permission ranks first, but the card under the user's keys does not change.
    expect(cardOf().getAttribute('aria-label')).toContain('Blocked by auto mode');
    const strip = screen.getByRole('group', { name: 'Then' });
    expect(within(strip).getByRole('button', { name: /upload-fix/ }).textContent).toContain(
      'Permission',
    );
  });

  it('shows the session first case once the shown card is final', () => {
    render(<CaseRegion sessionId="session-1" />);
    const block = caseFixture('auto-block', { id: 'block-1', sessionId: 'session-1' });
    setCases([block]);
    setCases([block, mine('perm-1')]);
    setCases([
      { ...block, state: 'decided', closedAt: '2026-12-01T10:01:00.000Z' },
      mine('perm-1'),
    ]);
    expect(cardOf().getAttribute('aria-label')).toContain('Permission');
  });

  it('shows the case a Then-strip click opens, also in the same session', () => {
    render(<CaseRegion sessionId="session-1" />);
    const block = caseFixture('auto-block', { id: 'block-1', sessionId: 'session-1' });
    setCases([block, mine('perm-1')]);
    expect(cardOf().getAttribute('aria-label')).toContain('Permission');
    // The first case is the permission; open the block from the strip.
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Then' })).getByRole('button', {
        name: /upload-fix/,
      }),
    );
    expect(cardOf().getAttribute('aria-label')).toContain('Blocked by auto mode');
    expect(useAppStore.getState().selectedCaseId).toBe('block-1');
  });

  it('keeps the session card when the inbox picks another case automatically and Back is pressed', () => {
    render(<CaseRegion sessionId="session-1" />);
    const block = caseFixture('auto-block', { id: 'block-1', sessionId: 'session-1' });
    setCases([block]);
    setCases([block, mine('perm-1')]);
    expect(cardOf().getAttribute('aria-label')).toContain('Blocked by auto mode');
    // The inbox opens with its first row selected (the permission), then the user goes back.
    act(() => {
      useAppStore.getState().showInbox();
    });
    expect(useAppStore.getState().selectedCaseId).toBe('perm-1');
    act(() => {
      useAppStore.getState().showSessions();
    });
    expect(cardOf().getAttribute('aria-label')).toContain('Blocked by auto mode');
  });

  it('moves focus to the new card from a Then-strip button inside the region', () => {
    render(<CaseRegion sessionId="session-1" />);
    const block = caseFixture('auto-block', { id: 'block-1', sessionId: 'session-1' });
    setCases([block]);
    setCases([block, mine('perm-1'), theirs('other-1')]);
    const stripButton = within(screen.getByRole('group', { name: 'Then' })).getByRole('button', {
      name: /report-export/,
    });
    stripButton.focus();
    // The shown card goes final: the next card takes the focus from the strip button (still
    // inside the region), and the focus does not fall back to the body.
    setCases([
      { ...block, state: 'decided', closedAt: '2026-12-01T10:01:00.000Z' },
      mine('perm-1'),
      theirs('other-1'),
    ]);
    expect(document.activeElement).toBe(cardOf());
  });
});
