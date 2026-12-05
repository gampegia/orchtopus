// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectView, SessionView } from '../../shared/api-types';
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
  api.reply('/v1/sessions', started);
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
