// The session word follows the open cases (M3 wave 1, A4): the real app, the real guard and the
// fake CLI. During a danger hold `agents` says working / busy, so the derived word alone would
// read "running" while the card waits; the overlay makes the row say "needs you" until the hold.
import { expect, test, type Locator } from '@playwright/test';
import { caseCard, holdButton, selectSession, sessionRow } from './helpers/cards';
import { createNeedsYouApp, type NeedsYouApp } from './helpers/needs-you-app';

const FORCE_PUSH = 'git push --force origin upload-fix';
const TASK = 'upload-fix';

/**
 * The `danger` scenario of the fake CLI, with a gate before its last step: after the hold the
 * session stays working / busy until the test lets it finish, so "running" is not a race with
 * the scenario's own `done / idle`.
 */
const DANGER_HELD_OPEN = {
  steps: [
    { at: 0, state: 'working', status: 'busy', output: '● Force pushing branch\r\n' },
    {
      at: 100,
      ask: {
        event: 'PreToolUse',
        fixture: 'PreToolUse.bash',
        toolCall: {
          tool_name: 'Bash',
          tool_input: { command: FORCE_PUSH, description: 'Force push upload-fix branch' },
        },
      },
    },
    { at: 150, gate: 'finish', state: 'done', status: 'idle', output: '● Done.\r\n' },
  ],
};

let env: NeedsYouApp | undefined;

test.describe('session words', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch({ [TASK]: DANGER_HELD_OPEN });
  });

  test.afterAll(async () => {
    const done = env;
    env = undefined;
    // A failed test leaves the fake at its gate; let it finish before the folders go.
    try {
      done?.releaseGate(TASK, 'finish');
    } catch {
      // No such session: the test failed before it started.
    }
    await done?.dispose();
  });

  // Needs the real `sessionCases` of the case service (lane 1, Task 1.3); with the Task 0 stub
  // `{ counted: 0, stalled: false }` the row stays "running" while the card waits.
  test.fixme('the session row shows needs you with the danger card open and running after the hold', async () => {
    if (env === undefined) throw new Error('app not started');
    const page = env.page();
    const row: Locator = sessionRow(page, TASK);
    await env.startSession(TASK);
    await selectSession(page, TASK);

    const card = caseCard(page);
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).toContainText('Danger');
    // The fake says working / busy all along; the open danger case makes the word "needs you".
    expect(env.fakeAgent(TASK).state).toBe('working');
    await expect(row).toContainText('needs you', { timeout: 5_000 });
    await expect(page.getByRole('main').locator('.session-header')).toContainText('needs you');

    await holdButton(page, card.getByRole('button', { name: /Hold to allow once/ }), 1_300);
    await expect.poll(() => env?.ranCommands(TASK), { timeout: 20_000 }).toEqual([FORCE_PUSH]);
    await expect(card).toHaveCount(0, { timeout: 15_000 });
    await expect(row).toContainText('running', { timeout: 5_000 });
    await expect(row).not.toContainText('needs you');

    env.releaseGate(TASK, 'finish');
  });
});
