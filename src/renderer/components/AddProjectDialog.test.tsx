// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InspectResult } from '../../shared/api-types';
import { setApiClientForTests } from '../state/store';
import { createFakeApi, type FakeApi } from '../test-helpers/fake-api';
import { AddProjectDialog } from './AddProjectDialog';

let api: FakeApi;

const inspected: InspectResult = {
  repo: {
    ok: true,
    root: 'C:\\work\\acme-app',
    defaultBranch: 'main',
    currentBranch: 'main',
    remotes: [],
    provider: null,
  },
  checkCommands: { test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck' },
  copyList: ['.env', '.env.local'],
  branchPrefix: 'orch/',
  trust: 'trusted',
  setup: [],
};

beforeEach(() => {
  api = createFakeApi();
  api.reply('/v1/projects/inspect', inspected);
  api.reply('/v1/projects', { id: 'acme-app' });
  setApiClientForTests(api.client);
});

afterEach(() => {
  cleanup();
  setApiClientForTests(null);
});

async function check(): Promise<void> {
  render(<AddProjectDialog onClose={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Folder'), { target: { value: 'C:\\work\\acme-app' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check' }));
  await screen.findByLabelText('Branch prefix', undefined, { timeout: 3000 });
}

const advanced = (): HTMLElement => screen.getByRole('button', { name: 'Advanced' });

describe('AddProjectDialog defaults', () => {
  it('pre-fills the check commands, the copy list and the branch prefix after Check', async () => {
    await check();
    expect(screen.getByLabelText<HTMLInputElement>('Test').value).toBe('npm test');
    expect(screen.getByLabelText<HTMLInputElement>('Lint').value).toBe('npm run lint');
    expect(screen.getByLabelText<HTMLInputElement>('Type check').value).toBe('npm run typecheck');
    expect(screen.getByLabelText<HTMLInputElement>('Branch prefix').value).toBe('orch/');
    const list = screen.getByRole('list', { name: 'Copy list', hidden: true });
    expect(list.textContent).toContain('.env');
    expect(list.textContent).toContain('.env.local');
  });

  it('gives every field exactly one hint line', async () => {
    await check();
    fireEvent.click(advanced());
    const fields = screen.getAllByRole('textbox');
    expect(fields.length).toBeGreaterThanOrEqual(6);
    for (const field of fields) {
      const ids = (field.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
      const hints = ids
        .map((id) => document.getElementById(id))
        .filter((node) => node?.classList.contains('field-hint') === true);
      expect(hints, field.getAttribute('aria-label') ?? field.id).toHaveLength(1);
      expect(hints[0]?.textContent.trim()).not.toBe('');
    }
  });

  it('words every hint as written', async () => {
    await check();
    const hintOf = (field: HTMLElement): string | undefined =>
      document.getElementById((field.getAttribute('aria-describedby') ?? '').split(' ')[0] ?? '')
        ?.textContent;
    expect(hintOf(screen.getByLabelText('Folder'))).toBe(
      'The top folder of the repository: paste the path or use Browse.',
    );
    expect(hintOf(screen.getByLabelText('Test'))).toBe('Runs the tests. Empty skips this check.');
    expect(hintOf(screen.getByLabelText('Lint'))).toBe(
      'Checks code style. Empty skips this check.',
    );
    expect(hintOf(screen.getByLabelText('Type check'))).toBe(
      'Checks types. Empty skips this check.',
    );
    expect(hintOf(screen.getByLabelText('File to copy'))).toBe(
      'Git-ignored files, such as .env, copied into each new worktree. Empty is fine.',
    );
    expect(hintOf(screen.getByLabelText('Branch prefix'))).toBe(
      'New session branches start with this.',
    );
  });

  it('says what the copy list copies and that empty is fine', async () => {
    await check();
    const hint = document.getElementById(
      screen.getByLabelText('File to copy').getAttribute('aria-describedby') ?? '',
    );
    expect(hint?.textContent).toMatch(/copied into each new worktree/);
    expect(hint?.textContent).toMatch(/Empty is fine/);
  });
});

describe('AddProjectDialog Advanced', () => {
  it('is collapsed at first and holds the copy list and the branch prefix', async () => {
    await check();
    expect(advanced().getAttribute('aria-expanded')).toBe('false');
    const prefix = screen.getByLabelText('Branch prefix');
    const panel = prefix.closest('[hidden]');
    expect(panel).not.toBeNull();
    expect(panel?.contains(screen.getByRole('list', { name: 'Copy list', hidden: true }))).toBe(
      true,
    );
    expect(panel?.contains(screen.getByLabelText('Test'))).toBe(false);
  });

  it('shows both fields once expanded', async () => {
    await check();
    fireEvent.click(advanced());
    expect(advanced().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('Branch prefix').closest('[hidden]')).toBeNull();
    expect(screen.getByLabelText('File to copy').closest('[hidden]')).toBeNull();
  });

  it('adds the project without opening Advanced and posts the detected defaults', async () => {
    await check();
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    await waitFor(() => {
      expect(api.calls.some((call) => call.path === '/v1/projects')).toBe(true);
    });
    const post = api.calls.find((call) => call.path === '/v1/projects');
    expect(post?.body).toMatchObject({
      path: 'C:\\work\\acme-app',
      checkCommands: { test: 'npm test', lint: 'npm run lint', typecheck: 'npm run typecheck' },
      copyList: ['.env', '.env.local'],
      branchPrefix: 'orch/',
    });
  });
});
