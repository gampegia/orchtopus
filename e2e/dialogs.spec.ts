// The add-project dialog (refusals, setup checklist, trust step) and the new-session dialog
// (derived branch, fetch failure, field errors, remembered start values) and the remove dialog's
// ignored-files list against the fake CLI.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { SETUP_ITEM_IDS } from '../src/main/projects/setup-check';
import { STREAM_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from '../src/shared/api-types';
import type { PreloadApi } from '../src/shared/preload-api';
import { createTempRepo, type TempRepo } from '../src/main/test-helpers/temp-repo';
import { cleanupFakeClaude, closeApp, launchApp, makeTempDir, removeTempDir } from './launch';

let app: ElectronApplication | undefined;
let page: Page;
let repo: TempRepo;
// No .claude.json in this Claude home: the demo repo starts untrusted.
let claudeHomeDir: string | undefined;
/** The Claude home; beforeAll creates it, so the runner's listing pass leaves no folder behind. */
function claudeHome(): string {
  if (claudeHomeDir === undefined) throw new Error('Claude home not created');
  return claudeHomeDir;
}
let cleanupLaunch: (() => void) | undefined;

/** Makes the folder picker return this path, as if the user picked it. */
async function pickFolderReturns(path: string): Promise<void> {
  if (app === undefined) throw new Error('app not started');
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [picked] });
  }, path);
}

function addDialog() {
  return page.getByRole('dialog', { name: 'Add a project' });
}

function sessionDialog() {
  return page.getByRole('dialog', { name: /^New session in/ });
}

/** A session row; `includeHidden` looks past an open modal, which hides the list. */
function row(task: string, includeHidden = false) {
  return page
    .getByRole('navigation', { name: 'Sessions', includeHidden })
    .getByRole('option', { name: new RegExp(task), includeHidden });
}

/** The text in the trust step's xterm buffer. */
async function trustTerminalText(): Promise<string> {
  return page.evaluate(() => {
    const host = document.querySelector<
      Element & {
        orchtopusTerminal?: {
          buffer: {
            active: {
              length: number;
              getLine(i: number): { translateToString(trim: boolean): string } | undefined;
            };
          };
        };
      }
    >('[data-trust-terminal]');
    const buffer = host?.orchtopusTerminal?.buffer.active;
    if (buffer === undefined) return '';
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  });
}

/** The id of the trust terminal on screen. */
async function trustTerminalId(): Promise<string> {
  const id = await page.locator('[data-trust-terminal]').getAttribute('data-trust-terminal');
  if (id === null) throw new Error('No trust terminal');
  return id;
}

/**
 * Whether the trust PTY still runs, without killing it: a stream to an unknown terminal is
 * closed at once, a live one stays open (several clients may watch one terminal).
 */
async function trustTerminalAlive(id: string): Promise<boolean> {
  return page.evaluate(
    async ({ id, streamProtocol, tokenPrefix }) => {
      const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
      const { baseUrl, token } = await bridge.connection();
      const url = `${baseUrl.replace(/^http:/, 'ws:')}/v1/terminals/${encodeURIComponent(id)}`;
      const socket = new WebSocket(url, [streamProtocol, `${tokenPrefix}${token}`]);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          socket.close();
          resolve(true);
        }, 1000);
        socket.onclose = () => {
          clearTimeout(timer);
          resolve(false);
        };
      });
    },
    { id, streamProtocol: STREAM_PROTOCOL, tokenPrefix: TOKEN_PROTOCOL_PREFIX },
  );
}

/** Ignores `*.log` in every worktree of the demo repo (the shared info/exclude); once only. */
function ignoreLogs(): void {
  const exclude = join(repo.root, '.git', 'info', 'exclude');
  const current = readFileSync(exclude, 'utf8');
  if (!current.split(/\r?\n/).includes('*.log')) writeFileSync(exclude, `${current}*.log\n`);
}

async function openNewSession(): Promise<void> {
  await page.getByRole('button', { name: 'New session in acme-app' }).click();
  await expect(sessionDialog()).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  claudeHomeDir = makeTempDir('orchtopus-e2e-claude-');
  repo = await createTempRepo({ withRemote: true });
  mkdirSync(join(repo.root, 'src'));
  const launched = await launchApp({ claudeHome: claudeHome() });
  cleanupLaunch = launched.cleanup;
  app = launched.app;
  page = launched.page;
  await expect(page.getByRole('contentinfo')).toContainText('API connected', { timeout: 15_000 });
});

test.afterAll(async () => {
  try {
    if (app !== undefined) await closeApp(app);
  } finally {
    // Ends the fake background workers this test started, then removes the temp folders.
    if (claudeHomeDir !== undefined) cleanupFakeClaude(claudeHomeDir);
    await repo.cleanup();
    if (claudeHomeDir !== undefined) removeTempDir(claudeHomeDir);
    cleanupLaunch?.();
  }
});

test('refuses a subfolder with a clear message', async () => {
  await pickFolderReturns(join(repo.root, 'src'));
  await page.getByRole('button', { name: 'Add a project' }).click();
  await expect(addDialog()).toBeVisible();
  await addDialog().getByRole('button', { name: 'Browse' }).click();
  await expect(addDialog().getByRole('alert')).toContainText(
    'Pick the top folder of the repository',
  );
  await expect(addDialog().getByRole('button', { name: 'Add project' })).toBeDisabled();
});

test('shows every setup item with a word', async () => {
  const folder = addDialog().getByLabel('Folder');
  await folder.fill(repo.root);
  await addDialog().getByRole('button', { name: 'Check' }).click();
  const items = addDialog().getByRole('list', { name: 'Setup check' }).getByRole('listitem');
  // hooks-disabled only appears while a settings file sets disableAllHooks (not in the test setup).
  await expect(items).toHaveCount(SETUP_ITEM_IDS.filter((id) => id !== 'hooks-disabled').length);
  for (const item of await items.all()) {
    await expect(item.locator('[data-status-word]')).toHaveText(
      /^(Ready|Suggestion|Needs fixing|Note)$/,
    );
  }
  await expect(addDialog().getByText('main', { exact: true })).toBeVisible();
  await expect(addDialog().getByLabel('Branch prefix')).toHaveValue('orch/');
  await expect(addDialog().getByRole('button', { name: 'Add project' })).toBeEnabled();
});

test('Close terminal kills the trust PTY', async () => {
  const step = addDialog().getByRole('region', { name: 'Workspace trust' });
  await step.getByRole('button', { name: 'Trust in Claude Code' }).click();
  await expect.poll(trustTerminalText, { timeout: 15_000 }).toContain('Do you trust');
  const id = await trustTerminalId();
  expect(await trustTerminalAlive(id)).toBe(true);
  await step.getByRole('button', { name: 'Close terminal' }).click();
  await expect(page.locator('[data-trust-terminal]')).toHaveCount(0);
  await expect.poll(() => trustTerminalAlive(id), { timeout: 5_000 }).toBe(false);
});

test('F6 leaves the trust terminal for Close terminal, which Enter then presses', async () => {
  const step = addDialog().getByRole('region', { name: 'Workspace trust' });
  await step.getByRole('button', { name: 'Trust in Claude Code' }).click();
  await expect.poll(trustTerminalText, { timeout: 15_000 }).toContain('Do you trust');
  const id = await trustTerminalId();
  await expect(step.getByText('F6 leaves the terminal')).toBeVisible();
  await page.keyboard.press('F6');
  const close = step.getByRole('button', { name: 'Close terminal' });
  await expect(close).toBeFocused();
  // xterm did not send F6 to the PTY.
  expect(await trustTerminalText()).not.toContain('[17~');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-trust-terminal]')).toHaveCount(0);
  await expect.poll(() => trustTerminalAlive(id), { timeout: 5_000 }).toBe(false);
});

test('trust step trusts an untrusted demo repo through the terminal and closes it', async () => {
  const step = addDialog().getByRole('region', { name: 'Workspace trust' });
  await step.getByRole('button', { name: 'Trust in Claude Code' }).click();
  await expect(step.getByRole('button', { name: 'Close terminal' })).toBeVisible();
  await expect.poll(trustTerminalText, { timeout: 15_000 }).toContain('Do you trust');
  const id = await trustTerminalId();
  await page.locator('[data-trust-terminal]').click();
  await page.keyboard.type('1');
  await page.keyboard.press('Enter');
  // The dialog checks trust every 2 s and closes the terminal once Claude Code trusts the folder.
  await expect(page.locator('[data-trust-terminal]')).toHaveCount(0, { timeout: 10_000 });
  await expect(step).toContainText('Claude Code trusts this folder');
  await expect.poll(() => trustTerminalAlive(id), { timeout: 5_000 }).toBe(false);
});

test('adds acme-app and shows the project empty state', async () => {
  await addDialog().getByRole('button', { name: 'Add project' }).click();
  await expect(addDialog()).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Sessions' })).toContainText('acme-app');
  await expect(
    page.getByRole('main').getByRole('button', { name: 'Start a session' }),
  ).toBeVisible();
});

test('new session derives orch/upload-fix and starts it', async () => {
  await page.getByRole('main').getByRole('button', { name: 'Start a session' }).click();
  await expect(sessionDialog()).toBeVisible();
  await sessionDialog().getByLabel('Task').fill('upload-fix');
  await expect(sessionDialog().getByLabel('Branch')).toHaveValue('orch/upload-fix');
  await expect(sessionDialog().getByLabel('Base')).toHaveValue('remote');
  await sessionDialog().getByRole('button', { name: 'Start session' }).click();
  await expect(sessionDialog()).toHaveCount(0, { timeout: 15_000 });
  await expect(row('upload-fix')).toBeVisible();
});

test('fetch failure offers start from local and the second request carries a new requestId', async () => {
  // The remote goes away, so the fetch before the start fails.
  if (repo.remote === null) throw new Error('repo has no remote');
  renameSync(repo.remote, `${repo.remote}.gone`);
  const bodies: { base: string; requestId: string }[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/v1/sessions') {
      bodies.push(request.postDataJSON() as { base: string; requestId: string });
    }
  });
  await openNewSession();
  await sessionDialog().getByLabel('Task').fill('report-export');
  await sessionDialog().getByRole('button', { name: 'Start session' }).click();
  const alert = sessionDialog().getByRole('alert');
  await expect(alert).toContainText('Fetch failed:', { timeout: 15_000 });
  await expect(alert).toContainText('Start from the local branch?');
  await alert.getByRole('button', { name: 'Start from local' }).click();
  await expect(sessionDialog()).toHaveCount(0, { timeout: 15_000 });
  await expect(row('report-export')).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0]?.base).toBe('remote');
  expect(bodies[1]?.base).toBe('local');
  expect(bodies[1]?.requestId).not.toBe(bodies[0]?.requestId);
});

test('a duplicate task name shows an error under the task field', async () => {
  await openNewSession();
  await sessionDialog().getByLabel('Task').fill('upload-fix');
  await sessionDialog().getByLabel('Base').selectOption('local');
  await sessionDialog().getByRole('button', { name: 'Start session' }).click();
  const task = sessionDialog().getByLabel('Task');
  await expect(task).toHaveAttribute('aria-invalid', 'true');
  await expect(task).toHaveAccessibleDescription(/already exists/);
  await page.keyboard.press('Escape');
  await expect(sessionDialog()).toHaveCount(0);
});

test('remembers model, effort and mode for the next start', async () => {
  await openNewSession();
  const dialog = sessionDialog();
  await dialog.getByLabel('Task').fill('i18n-de');
  await dialog.getByLabel('Base').selectOption('local');
  await dialog.getByLabel('Model').selectOption('opus');
  await dialog.getByLabel('Effort').selectOption('high');
  await dialog.getByRole('radio', { name: 'Manual' }).check();
  await dialog.getByRole('button', { name: 'Start session' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
  await expect(row('i18n-de')).toBeVisible();

  await openNewSession();
  await expect(dialog.getByLabel('Model')).toHaveValue('opus');
  await expect(dialog.getByLabel('Effort')).toHaveValue('high');
  await expect(dialog.getByRole('radio', { name: 'Manual' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('remove lists ignored files and offers Remove with these files', async () => {
  // An ignored file the user changed in the worktree: removing the folder would delete it.
  const worktree = join(repo.root, '.claude', 'worktrees', 'upload-fix');
  writeFileSync(join(worktree, '.env'), 'API_URL=http://localhost:8080\n');
  await row('upload-fix').click();
  await page.getByRole('button', { name: 'More for upload-fix' }).click();
  await page.getByRole('menuitem', { name: 'Remove session' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove upload-fix?' });
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  const files = dialog.getByRole('list', { name: 'Ignored files', exact: true });
  await expect(files.getByRole('listitem')).toHaveText(['.env'], { timeout: 15_000 });
  await expect(dialog.getByRole('status')).toContainText(
    'Git ignores these files, so no commit holds them. Removing the folder deletes them.',
  );
  await expect(files).toHaveAttribute('tabindex', '0');
  const confirm = dialog.getByRole('button', { name: 'Remove with these files' });
  await expect(confirm).toBeFocused();
  await expect(row('upload-fix', true)).toBeVisible();

  // A new ignored file after the user saw the list: the confirmed digest no longer matches.
  ignoreLogs();
  writeFileSync(join(worktree, 'Ä.log'), 'log\n');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'The list changed. Check it again before you remove.',
    { timeout: 15_000 },
  );
  await expect(files.getByRole('listitem')).toHaveText(['.env', 'Ä.log']);
  await expect(confirm).toBeFocused();
  await confirm.click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
  await expect(row('upload-fix')).toHaveCount(0);
  expect(existsSync(worktree)).toBe(false);
});

test('a long ignored list shows the first 20 and the count of the rest', async () => {
  ignoreLogs();
  const worktree = join(repo.root, '.claude', 'worktrees', 'i18n-de');
  const long = `0-${'a-very-long-folder-free-file-name-'.repeat(5)}export.log`;
  const names = ['0-Äpfel-Übersicht.log', long];
  for (let i = 0; i < 23; i += 1) names.push(`run-${String(i).padStart(2, '0')}.log`);
  for (const name of names) writeFileSync(join(worktree, name), 'log\n');
  await row('i18n-de').click();
  await page.getByRole('button', { name: 'More for i18n-de' }).click();
  await page.getByRole('menuitem', { name: 'Remove session' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove i18n-de?' });
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  const files = dialog.getByRole('list', { name: 'Ignored files, first 20 of 25' });
  await expect(files.getByRole('listitem')).toHaveCount(20, { timeout: 15_000 });
  // Sorted by code unit: `a` before `Ä`.
  await expect(files.getByRole('listitem').nth(0)).toHaveText(long);
  await expect(files.getByRole('listitem').nth(1)).toHaveText('0-Äpfel-Übersicht.log');
  await expect(dialog.getByText('and 5 more', { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('ignored-files-dialog.png') });
  await dialog.getByRole('button', { name: 'Remove with these files' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });
  await expect(row('i18n-de')).toHaveCount(0);
});
