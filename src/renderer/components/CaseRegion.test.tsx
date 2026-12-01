// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseView } from '../../shared/api-types';
import { initialClientState } from '../../shared/client-state';
import { setApiClientForTests, useAppStore } from '../state/store';
import { caseFixture } from '../test-helpers/case-fixtures';
import { createFakeApi } from '../test-helpers/fake-api';
import { CaseRegion } from './CaseRegion';

beforeEach(() => {
  setApiClientForTests(createFakeApi().client);
  useAppStore.setState({ state: initialClientState(), selectedSessionId: 'session-1' });
});

afterEach(() => {
  cleanup();
  setApiClientForTests(null);
});

function setCases(cases: CaseView[]): void {
  act(() => {
    useAppStore.setState({ state: { ...initialClientState(), cases } });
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

    // A case of another session arriving later does not pull focus anywhere.
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    setCases([theirs('other-1'), mine('card-1'), theirs('other-2')]);
    expect(document.activeElement).toBe(field);

    // The user types in another field: the next card for this session keeps its hands off.
    setCases([theirs('other-1'), mine('card-2')]);
    expect(screen.getByRole('article').getAttribute('aria-label')).toContain('Permission');
    expect(document.activeElement).toBe(field);
    field.remove();
  });
});
