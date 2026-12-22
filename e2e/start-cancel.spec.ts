// Cancel in the new-session dialog while the start still runs (finding F1): the fake CLI answers
// `plugin list` late, the test cancels once the worktree exists, and the start removes the
// half-made session: no row in the sidebar, no worktree folder, no background session.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { AppSnapshot } from '../src/shared/api-types';
import type { PreloadApi } from '../src/shared/preload-api';
import { createTempRepo, git, type TempRepo } from '../src/main/test-helpers/temp-repo';
import { waitForReady } from './helpers/ready';
import { cleanupFakeClaude, closeApp, launchApp, makeTempDir, removeTempDir } from './launch';

const FAKE_CLAUDE = resolve(__dirname, '..', 'tooling', 'fake-claude', 'cli.mjs');
/** How late the fake's `plugin list` answers; a start runs it before and after the worktree. */
const LIST_DELAY_MS = 2500;

let app: ElectronApplication | undefined;
let page: Page;
let repo: TempRepo | undefined;
let claudeHomeDir: string | undefined;
/** The Claude home; beforeAll creates it, so the runner's listing pass leaves no folder behind. */
function claudeHome(): string {
  if (claudeHomeDir === undefined) throw new Error('Claude home not created');
  return claudeHomeDir;
}
let cleanupLaunch: (() => void) | undefined;

function repoRoot(): string {
  if (repo === undefined) throw new Error('repository not created');
  return repo.root;
}

/** Calls the local API from the renderer with the connection the preload gives it. */
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
      const { baseUrl, token } = await bridge.connection();
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path}: ${String(res.status)} ${text}`);
      return (text === '' ? undefined : JSON.parse(text)) as T;
    },
    { method, path, body },
  );
}

/** Sets the fake CLI's mod knobs (`<Claude home>/fake/plugins.json`). */
function setFakeMods(mods: Record<string, unknown>): void {
  const dir = join(claudeHome(), 'fake');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugins.json'), JSON.stringify(mods));
}

function fakeAgentNames(): string[] {
  const out = execFileSync(process.execPath, [FAKE_CLAUDE, 'agents', '--json', '--all'], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome() },
    encoding: 'utf8',
    windowsHide: true,
  });
  return (JSON.parse(out) as { name: string }[]).map((agent) => agent.name);
}

function sessionDialog() {
  return page.getByRole('dialog', { name: /^New session in/ });
}

/** A session row; `includeHidden` looks past an open modal, which hides the list. */
function row(task: string) {
  return page
    .getByRole('navigation', { name: 'Sessions', includeHidden: true })
    .getByRole('option', { name: new RegExp(task), includeHidden: true });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  claudeHomeDir = makeTempDir('orchtopus-e2e-claude-');
  repo = await createTempRepo();
  // The fake CLI reads workspace trust from the Claude home, like the real one.
  writeFileSync(
    join(claudeHome(), '.claude.json'),
    JSON.stringify({
      projects: { [repo.root.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } },
    }),
  );
  const launched = await launchApp({ claudeHome: claudeHome() });
  cleanupLaunch = launched.cleanup;
  app = launched.app;
  page = launched.page;
  await expect(page.getByRole('contentinfo')).toContainText('API connected', { timeout: 15_000 });
  await waitForReady(page);
  await api('POST', '/v1/projects', {
    path: repo.root,
    checkCommands: { test: null, lint: null, typecheck: null },
    copyList: [],
    branchPrefix: 'orch/',
    requestId: 'cancel-add-project',
  });
});

test.afterAll(async () => {
  try {
    if (app !== undefined) await closeApp(app);
  } finally {
    // Ends the fake background workers, then removes the temp folders.
    if (claudeHomeDir !== undefined) cleanupFakeClaude(claudeHomeDir);
    await repo?.cleanup();
    if (claudeHomeDir !== undefined) removeTempDir(claudeHomeDir);
    cleanupLaunch?.();
  }
});

test('Cancel during a start removes the half-made session and its worktree', async () => {
  // One task name per repeat, so no repeat depends on the cleanup of the one before.
  const task = `upload-fix-${String(test.info().repeatEachIndex)}`;
  const folder = join(repoRoot(), '.claude', 'worktrees', task);
  setFakeMods({ listDelayMs: LIST_DELAY_MS });
  try {
    await page.getByRole('button', { name: 'New session in acme-app' }).click();
    await expect(sessionDialog()).toBeVisible();
    await page.getByLabel('Task').fill(task);
    const answer = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().endsWith('/v1/sessions'),
    );
    await page.getByRole('button', { name: 'Start session' }).click();
    await expect(page.getByRole('button', { name: 'Starting' })).toBeDisabled();

    // The session row and its worktree exist; the start waits in the second mods check.
    await expect.poll(() => existsSync(folder), { timeout: 20_000 }).toBe(true);
    await expect(row(task)).toHaveCount(1);
    await sessionDialog().getByRole('button', { name: 'Cancel' }).click();
    await expect(sessionDialog()).toBeHidden();

    // The start stops at its next checkpoint and removes what it made.
    expect((await answer).status()).toBe(409);
    await expect(row(task)).toHaveCount(0);
    expect(existsSync(folder)).toBe(false);
    const state = await api<AppSnapshot>('GET', '/v1/state');
    expect(state.sessions.some((session) => session.task === task)).toBe(false);
    expect(fakeAgentNames()).not.toContain(task);
    // The branch the start made holds no commit: it is gone too.
    expect(git(repoRoot(), ['branch', '--list', `orch/${task}`])).toBe('');
  } finally {
    setFakeMods({});
  }
});
