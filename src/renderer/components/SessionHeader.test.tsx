// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionView } from '../../shared/api-types';
import { SessionHeader } from './SessionHeader';

afterEach(cleanup);

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'session-1',
    projectId: 'project-1',
    task: 'upload-fix',
    branch: 'feat/upload-fix',
    worktreePath: 'C:\\work\\acme-app-upload-fix',
    type: 'feature',
    state: 'running',
    stateReason: null,
    contextPct: 40,
    mode: 'auto',
    model: null,
    effort: null,
    terminal: { id: null, status: 'none' },
    createdAt: '2026-12-01T09:00:00.000Z',
    notice: null,
    modsNotice: null,
    ...overrides,
  };
}

describe('SessionHeader notices', () => {
  it('shows an info mods notice as a chip with its text', () => {
    render(
      <SessionHeader
        session={session({
          modsNotice: {
            chip: '2 mods off',
            text: 'Two mods were turned off for this session.',
            severity: 'info',
          },
        })}
      />,
    );
    const chip = screen.getByText('2 mods off');
    expect(chip.getAttribute('title')).toBe('Two mods were turned off for this session.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a red mods notice as a banner with a word', () => {
    render(
      <SessionHeader
        session={session({
          modsNotice: {
            chip: 'guard off',
            text: 'The guard is not loaded. Dangerous commands are not held.',
            severity: 'red',
          },
        })}
      />,
    );
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain('Mods problem');
    expect(banner.textContent).toContain(
      'The guard is not loaded. Dangerous commands are not held.',
    );
    expect(banner.querySelector('[data-signal="danger"]')).not.toBeNull();
  });

  it('shows the session notice as one line', () => {
    render(
      <SessionHeader
        session={session({ notice: 'The first prompt was not sent. Send it again.' })}
      />,
    );
    const line = screen.getByText('The first prompt was not sent. Send it again.');
    expect(line.closest('[role="status"]')).not.toBeNull();
  });

  it('shows nothing extra without notices', () => {
    render(<SessionHeader session={session()} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('SessionHeader failed start', () => {
  it('carries the full failure reason in a title', () => {
    const reason = 'The branch feat/upload-fix already exists in another worktree of acme-app';
    render(<SessionHeader session={session({ state: 'failed', stateReason: reason })} />);
    expect(screen.getByText(reason).getAttribute('title')).toBe(reason);
  });
});

describe('SessionHeader Stop', () => {
  it('the header shows Stop for stalled', () => {
    render(<SessionHeader session={session({ state: 'stalled' })} />);
    expect(screen.getByRole('button', { name: 'Stop' })).not.toBeNull();
  });

  it('shows no Stop for a stopped or failed session', () => {
    render(<SessionHeader session={session({ state: 'stopped' })} />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    cleanup();
    render(<SessionHeader session={session({ state: 'failed' })} />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
});
