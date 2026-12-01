// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../api/client';
import { setApiClientForTests } from '../state/store';
import { createFakeApi, type FakeApi } from '../test-helpers/fake-api';
import { SettingsDialog } from './SettingsDialog';

let api: FakeApi;

beforeEach(() => {
  api = createFakeApi();
  setApiClientForTests(api.client);
});

afterEach(() => {
  cleanup();
  setApiClientForTests(null);
});

const resetButton = (): HTMLElement =>
  screen.getByRole('button', { name: 'Reset notification registration' });

describe('SettingsDialog', () => {
  it('posts the reset route when the button is pressed', async () => {
    api.reply('/v1/notifications/reset', { ok: true });
    render(<SettingsDialog onClose={vi.fn()} />);
    expect(api.calls).toEqual([]);
    fireEvent.click(resetButton());
    await waitFor(() => {
      expect(api.calls).toEqual([
        { method: 'POST', path: '/v1/notifications/reset', body: undefined },
      ]);
    });
  });

  it('says to restart after a successful reset', async () => {
    api.reply('/v1/notifications/reset', { ok: true });
    render(<SettingsDialog onClose={vi.fn()} />);
    fireEvent.click(resetButton());
    expect(
      await screen.findByText(
        'Notification registration removed. Restart Orchtopus to register it again.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a failure reason inline, in the same dialog', async () => {
    api.reply(
      '/v1/notifications/reset',
      new ApiRequestError(500, 'Windows would not remove the registry entry'),
    );
    render(<SettingsDialog onClose={vi.fn()} />);
    fireEvent.click(resetButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Windows would not remove the registry entry');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByText(/Notification registration removed/)).toBeNull();
  });

  it('shows the reason of an answer that says ok: false', async () => {
    api.reply('/v1/notifications/reset', { ok: false, reason: 'The key is in use' });
    render(<SettingsDialog onClose={vi.fn()} />);
    fireEvent.click(resetButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The key is in use');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('disables the button while the request runs, so a second press sends nothing', async () => {
    render(<SettingsDialog onClose={vi.fn()} />);
    fireEvent.click(resetButton());
    await waitFor(() => {
      expect(resetButton().hasAttribute('disabled')).toBe(true);
    });
    fireEvent.click(resetButton());
    expect(api.calls).toHaveLength(1);
  });

  it('closes with Close', () => {
    const onClose = vi.fn();
    render(<SettingsDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
});
