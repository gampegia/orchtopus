// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    expect(alert.textContent).toBe('Could not reset: Windows would not remove the registry entry');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByText(/Notification registration removed/)).toBeNull();
  });

  it('shows the reason of an answer that says ok: false', async () => {
    api.reply('/v1/notifications/reset', { ok: false, reason: 'The key is in use' });
    render(<SettingsDialog onClose={vi.fn()} />);
    fireEvent.click(resetButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Could not reset: The key is in use');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('keeps the button focusable while the request runs, and a second press posts nothing', async () => {
    render(<SettingsDialog onClose={vi.fn()} />);
    resetButton().focus();
    fireEvent.click(resetButton());
    await waitFor(() => {
      expect(resetButton().getAttribute('aria-disabled')).toBe('true');
    });
    expect(resetButton().hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(resetButton());
    fireEvent.click(resetButton());
    fireEvent.click(resetButton());
    expect(api.calls).toHaveLength(1);
  });

  it('names the dialog and the section, and describes the section', () => {
    render(<SettingsDialog onClose={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Notifications' })).toBeTruthy();
    const describedBy = screen.getByRole('dialog').getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy ?? '')?.textContent).toContain('shortcut');
  });

  it('styles the title bar Settings button above the .btn.small padding rule', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'cards.css'), 'utf8');
    expect(css).toMatch(/\.titlebar-end \.btn\.titlebar-settings\s*\{[^}]*padding:\s*0/);
  });

  it('closes with Close', () => {
    const onClose = vi.fn();
    render(<SettingsDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
});
