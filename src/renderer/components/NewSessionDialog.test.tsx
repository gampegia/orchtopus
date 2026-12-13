// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectView, SessionView } from '../../shared/api-types';
import { ApiRequestError } from '../api/client';
import { initialClientState } from '../../shared/client-state';
import { setApiClientForTests, useAppStore } from '../state/store';
import { createFakeApi, type FakeApi } from '../test-helpers/fake-api';
import { NewSessionDialog } from './NewSessionDialog';

let api: FakeApi;

const project = {
  id: 'acme-app',
  name: 'acme-app',
  remotes: [],
  defaultBranch: 'main',
  branchPrefix: 'orch/',
  lastStart: { model: null, effort: null, mode: 'auto' },
} as unknown as ProjectView;

const started = { id: 'report-export', projectId: 'acme-app' } as SessionView;

beforeEach(() => {
  api = createFakeApi();
  setApiClientForTests(api.client);
  useAppStore.setState({
    state: {
      ...initialClientState(),
      ready: true,
      projects: [project],
      sessions: [{ id: 'upload-fix', projectId: 'acme-app' } as SessionView],
    },
    selectedSessionId: 'upload-fix',
    pendingSessionId: null,
    view: 'inbox',
  });
});

afterEach(() => {
  cleanup();
  setApiClientForTests(null);
});

describe('NewSessionDialog selection after a start', () => {
  it('selects the new session as pending and keeps it when a status message comes first', async () => {
    api.reply('/v1/sessions', started);
    const onClose = vi.fn();
    render(<NewSessionDialog project={project} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'report-export' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(useAppStore.getState().pendingSessionId).toBe('report-export');
    useAppStore
      .getState()
      .apply({ v: 1, kind: 'status', status: initialClientState().status, ready: true });
    const store = useAppStore.getState();
    expect(store.selectedSessionId).toBe('report-export');
    expect(store.view).toBe('sessions');
  });
});

/** Starts a session whose POST stays pending until the test replies. */
function startPending(onClose: () => void): string {
  render(<NewSessionDialog project={project} onClose={onClose} />);
  fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'report-export' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Starting' }).disabled).toBe(true);
  const body = api.calls.find((call) => call.path === '/v1/sessions')?.body as {
    requestId: string;
  };
  return body.requestId;
}

describe('NewSessionDialog cancel while a start runs', () => {
  it('Cancel stays enabled, sends the cancel and closes at once; the late answer selects nothing', async () => {
    const post = vi.spyOn(api.client, 'post');
    const onClose = vi.fn();
    const requestId = startPending(onClose);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls).toContainEqual({
      method: 'POST',
      path: `/v1/sessions/starts/${requestId}/cancel`,
      body: {},
    });
    // The start answers later (here: it was too late, so it succeeded): nothing is selected.
    api.reply('/v1/sessions', started);
    // The dialog's handler was attached first, so it has run once this await resumes.
    const startPost = post.mock.results[0]?.value as Promise<unknown>;
    await startPost;
    expect(useAppStore.getState().pendingSessionId).toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe('upload-fix');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a field edit while pending does not lose the id the cancel needs', () => {
    const onClose = vi.fn();
    const requestId = startPending(onClose);
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'report-export-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls).toContainEqual({
      method: 'POST',
      path: `/v1/sessions/starts/${requestId}/cancel`,
      body: {},
    });
  });

  it('Esc while pending cancels the same way', () => {
    const onClose = vi.fn();
    const requestId = startPending(onClose);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls.some((call) => call.path === `/v1/sessions/starts/${requestId}/cancel`)).toBe(
      true,
    );
  });

  it('a failed cancel request is only logged', async () => {
    const error = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onClose = vi.fn();
    const requestId = startPending(onClose);
    api.reply(`/v1/sessions/starts/${requestId}/cancel`, new ApiRequestError(409, 'Too late.'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(error).toHaveBeenCalled();
    });
    error.mockRestore();
  });

  it('Cancel without a pending start only closes', () => {
    const onClose = vi.fn();
    render(<NewSessionDialog project={project} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls).toHaveLength(0);
  });
});
