// The needs-you flows end to end (plan Task 21 step 3): the real app, the real hook helper and
// guard, the fake CLI playing the scenarios of Task 20d. Each describe owns one app, so a flow
// never inherits the open cases of another. The toast click has no e2e: production code gets no
// test-only entry point (Task 15 unit tests and the Task 23 contract run cover it).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { caseKeyString } from '../src/shared/cases';
import type { OpenCaseRequest } from '../src/shared/api-types';
import type { CaseOpenedPayload } from '../src/shared/events';
import type { PreloadApi } from '../src/shared/preload-api';
import { hashToolInput, sha256Hex } from '../src/shared/hash';
import { openStore } from '../src/main/store/event-log';
import { caseCard, holdButton, selectSession } from './helpers/cards';
import { createNeedsYouApp, type NeedsYouApp } from './helpers/needs-you-app';

let env: NeedsYouApp;

/** Disposes the app of a describe and forgets it, so a failing beforeAll shows its own error. */
async function disposeEnv(): Promise<void> {
  const done = env as NeedsYouApp | undefined;
  env = undefined as unknown as NeedsYouApp;
  await done?.dispose();
}

function page(): Page {
  return env.page();
}

const card = (): Locator => caseCard(page());
const openSession = (task: string): Promise<void> => selectSession(page(), task);

/** The decisions a session's hooks printed, in order. */
function decisions(task: string): Record<string, unknown>[] {
  return env
    .hookOut(task)
    .map((line) => (line['hookSpecificOutput'] as { decision?: Record<string, unknown> }).decision)
    .filter((decision): decision is Record<string, unknown> => decision !== undefined);
}

async function expectDecision(task: string): Promise<Record<string, unknown>> {
  await expect.poll(() => decisions(task).length, { timeout: 15_000 }).toBeGreaterThan(0);
  const [first] = decisions(task);
  return first as Record<string, unknown>;
}

/** The case events of a session, in order, as `type` (plus the signal or reason when set). */
async function caseEvents(task: string): Promise<string[]> {
  const { id } = await env.sessionByTask(task);
  return env
    .events()
    .filter((event) => event.sessionId === id && event.type.startsWith('case.'))
    .map((event) => event.type);
}

test.describe('decisions on permission and question cards', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch({
      'perm-allow': 'permission',
      'perm-deny': {
        steps: [
          { at: 0, state: 'working', status: 'busy', output: '● Running node script\r\n' },
          {
            at: 100,
            ask: {
              event: 'PermissionRequest',
              fixture: 'PermissionRequest.bash-print',
              variant: 'bom',
            },
          },
          { at: 150, state: 'done', status: 'idle', output: '● Done.\r\n' },
        ],
      },
      'perm-stop': 'permission',
      'perm-term': 'permission',
      'perm-live': 'permission',
      'ask-pick': {
        steps: [
          { at: 0, state: 'working', status: 'busy', output: '● Asking a question\r\n' },
          {
            at: 100,
            ask: {
              event: 'PermissionRequest',
              fixture: 'PermissionRequest.ask-user-question',
              variant: 'crlf',
            },
          },
          { at: 150, state: 'done', status: 'idle', output: '● Done.\r\n' },
        ],
      },
    });
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('permission card shows the explanation; Allow once reaches the session', async () => {
    await env.startSession('perm-allow');
    await openSession('perm-allow');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card()).toContainText('Permission');
    await expect(card()).toContainText('Run node one-liner printing K7_PERM');
    await card()
      .getByRole('button', { name: /^Allow once/ })
      .click();

    const decision = await expectDecision('perm-allow');
    expect(decision['behavior']).toBe('allow');
    await expect
      .poll(() => env.ranCommands('perm-allow'))
      .toEqual([`node -e "console.log('K7_PERM')"`]);
    await expect(card()).toHaveCount(0, { timeout: 15_000 });
    await expect
      .poll(() => caseEvents('perm-allow'), { timeout: 15_000 })
      .toContain('case.delivered');
    // The decision is logged before it is delivered.
    const events = await caseEvents('perm-allow');
    expect(events.indexOf('case.opened')).toBeLessThan(events.indexOf('case.decided'));
    expect(events.indexOf('case.decided')).toBeLessThan(events.indexOf('case.delivered'));
  });

  test('Deny, keep going with a note, and Deny and stop', async () => {
    await env.startSession('perm-deny');
    await openSession('perm-deny');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await card().getByRole('button', { name: /^Deny/ }).click();
    await card().getByLabel('Note for Claude (optional)').fill('use pnpm instead');
    await card()
      .getByRole('button', { name: /^Deny, keep going/ })
      .click();
    const kept = await expectDecision('perm-deny');
    expect(kept).toMatchObject({ behavior: 'deny', message: 'use pnpm instead' });
    expect(kept['interrupt']).not.toBe(true);
    expect(env.ranCommands('perm-deny')).toEqual([]);
    await expect(card()).toHaveCount(0, { timeout: 15_000 });

    await env.startSession('perm-stop');
    await openSession('perm-stop');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await card().getByRole('button', { name: /^Deny/ }).click();
    await card().getByLabel('Note for Claude (optional)').fill('not now');
    await card().getByRole('button', { name: 'Deny and stop' }).click();
    const stopped = await expectDecision('perm-stop');
    expect(stopped).toMatchObject({ behavior: 'deny', message: 'not now', interrupt: true });
    expect(env.ranCommands('perm-stop')).toEqual([]);
    await expect(card()).toHaveCount(0, { timeout: 15_000 });
  });

  test('question card sends the chosen answer', async () => {
    await env.startSession('ask-pick');
    await openSession('ask-pick');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card()).toContainText('Do you prefer red or blue?');
    await card().getByRole('button', { name: /Blue/ }).click();
    await card()
      .getByRole('button', { name: /^Send answer/ })
      .click();
    const decision = await expectDecision('ask-pick');
    expect(decision['behavior']).toBe('allow');
    expect(decision['updatedInput']).toMatchObject({
      answers: { 'Do you prefer red or blue?': 'Blue' },
    });
    // The fake runs the tool with the updated input (updatedInput forwarding).
    await expect
      .poll(() => env.ranInputs('ask-pick'), { timeout: 15_000 })
      .toMatchObject([{ answers: { 'Do you prefer red or blue?': 'Blue' } }]);
    await expect(card()).toHaveCount(0, { timeout: 15_000 });
  });

  test('terminal answer first: the card closes; a later click gets "Already answered in the terminal"', async () => {
    // The page stops hearing the stream on demand, so the card stays on screen after the case
    // closed: the click of a user who has not seen the terminal answer yet.
    let frozen = false;
    await page().routeWebSocket(/\/v1\/events/, (client) => {
      const server = client.connectToServer();
      client.onMessage((message) => {
        server.send(message);
      });
      server.onMessage((message) => {
        if (!frozen) client.send(message);
      });
    });
    await page().reload();
    await expect(page().getByRole('contentinfo')).toContainText('API connected', {
      timeout: 20_000,
    });

    await env.startSession('perm-term');
    await openSession('perm-term');
    await expect(card()).toBeVisible({ timeout: 20_000 });

    frozen = true;
    env.releaseGate('perm-term', 'terminal-yes');
    await expect.poll(() => env.ranCommands('perm-term'), { timeout: 15_000 }).toHaveLength(1);
    await expect.poll(() => caseEvents('perm-term'), { timeout: 15_000 }).toContain('case.closed');
    await expect(card()).toBeVisible();

    await card()
      .getByRole('button', { name: /^Allow once/ })
      .click();
    await expect(card().getByRole('alert')).toHaveText('Already answered in the terminal');
    // Nothing was decided or delivered: the hook helper got no answer from the app.
    expect(await caseEvents('perm-term')).toEqual(['case.opened', 'case.closed']);
    expect(decisions('perm-term')).toEqual([]);

    // A fresh page (snapshot) shows the case as closed, not as waiting.
    frozen = false;
    await page().unrouteAll({ behavior: 'ignoreErrors' });
    await page().reload();
    await expect(page().getByRole('contentinfo')).toContainText('API connected', {
      timeout: 20_000,
    });
    await openSession('perm-term');
    await expect(card()).toHaveCount(0);
  });

  test('terminal answer first with the page in step: the card closes on its own', async () => {
    await env.startSession('perm-live');
    await openSession('perm-live');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    env.releaseGate('perm-live', 'terminal-yes');
    await expect.poll(() => env.ranCommands('perm-live'), { timeout: 15_000 }).toHaveLength(1);
    await expect(card()).toHaveCount(0, { timeout: 15_000 });
    expect(await caseEvents('perm-live')).toEqual(['case.opened', 'case.closed']);
    expect(decisions('perm-live')).toEqual([]);
  });
});

const FORCE_PUSH = 'git push --force origin upload-fix';

/** A scenario that runs one dangerous command (`PreToolUse`) the given number of times in a row. */
function dangerScenario(times: number, command = FORCE_PUSH): { steps: object[] } {
  const ask = {
    event: 'PreToolUse',
    fixture: 'PreToolUse.bash',
    toolCall: { tool_name: 'Bash', tool_input: { command, description: 'Force push the branch' } },
  };
  return {
    steps: [
      { at: 0, state: 'working', status: 'busy', output: '● Force pushing branch\r\n' },
      ...Array.from({ length: times }, (_, index) => ({ at: 100 + index * 50, ask })),
      { at: 100 + times * 50, state: 'done', status: 'idle', output: '● Done.\r\n' },
    ],
  };
}

const hold = (button: Locator, ms: number): Promise<void> => holdButton(page(), button, ms);

test.describe('danger hold', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch({ 'danger-hold': dangerScenario(2) });
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('danger: Enter and Space do nothing; a 500 ms press does nothing; a 1 s pointer hold allows once; the same command again needs a new hold', async () => {
    await env.startSession('danger-hold');
    await openSession('danger-hold');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card()).toContainText('Danger');
    await expect(card()).toContainText(FORCE_PUSH);
    const button = card().getByRole('button', { name: /Hold to allow once/ });
    await expect(button).toBeVisible();

    // Keys do nothing: not on the button, not on the card.
    await button.focus();
    await page().keyboard.press('Enter');
    await page().keyboard.press('Space');
    await card().focus();
    await page().keyboard.press('Enter');
    await page().keyboard.press('Space');
    // A press that ends before the hold time does nothing.
    await hold(button, 500);
    await page().waitForTimeout(1_500);
    expect(env.hookOut('danger-hold')).toEqual([]);
    expect(env.ranCommands('danger-hold')).toEqual([]);
    expect((await env.cases('danger-hold'))[0]?.state).toBe('open');

    // A one second pointer hold allows this one call.
    await hold(button, 1_300);
    await expect
      .poll(() => env.ranCommands('danger-hold'), { timeout: 20_000 })
      .toEqual([FORCE_PUSH]);

    // The same command again is a new case: it needs a new hold.
    const next = card().getByRole('button', { name: /Hold to allow once/ });
    await expect(next).toBeVisible({ timeout: 20_000 });
    await next.focus();
    await page().keyboard.press('Enter');
    await page().waitForTimeout(1_500);
    expect(env.ranCommands('danger-hold')).toEqual([FORCE_PUSH]);
    await hold(next, 1_300);
    await expect
      .poll(() => env.ranCommands('danger-hold'), { timeout: 20_000 })
      .toEqual([FORCE_PUSH, FORCE_PUSH]);
    const events = await caseEvents('danger-hold');
    expect(events.filter((type) => type === 'case.opened')).toHaveLength(2);
    expect(events.filter((type) => type === 'case.decided')).toHaveLength(2);
  });
});

test.describe('app closed before the danger call', () => {
  test.describe.configure({ mode: 'serial' });
  const scenarios = {
    'parked-call': {
      steps: [
        { at: 0, state: 'working', status: 'busy', output: '● Force pushing branch\r\n' },
        {
          at: 100,
          gate: 'danger-go',
          ask: {
            event: 'PreToolUse',
            fixture: 'PreToolUse.bash',
            toolCall: {
              tool_name: 'Bash',
              tool_input: { command: FORCE_PUSH, description: 'Force push the branch' },
            },
          },
        },
        { at: 150, state: 'done', status: 'idle', output: '● Done.\r\n' },
      ],
    },
  };

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch(scenarios);
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('app closed before the danger call: parked, card "Parked. Claude was told to wait." on the next start, redacted text and the reason sentence', async () => {
    await env.startSession('parked-call');
    await expect.poll(() => env.fakeAgent('parked-call').state).toBe('working');
    await env.close();

    env.releaseGate('parked-call', 'danger-go');
    await expect
      .poll(() => env.hookOut('parked-call').length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    // Claude was told to wait and was not given the command's result.
    expect(env.hookOut('parked-call')).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'Paused for the user. Do not run it again or work around it. Stop and wait.',
        },
      },
    ]);
    expect(env.ranCommands('parked-call')).toEqual([]);

    await env.launch(scenarios);
    await openSession('parked-call');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card()).toContainText('Parked. Claude was told to wait.');
    // The full text was only in memory: the card shows the redacted text and says why.
    await expect(card().getByRole('region', { name: 'Command' })).toHaveText(FORCE_PUSH);
    await expect(card()).toContainText('Secret values in the command are hidden');
    await expect(card()).toContainText(
      'The full command is kept only in memory, so details are hidden after a restart.',
    );
    await expect(card().getByRole('button', { name: /Hold to allow once/ })).toBeVisible();
    expect((await env.cases('parked-call')).map((c) => [c.kind, c.state])).toEqual([
      ['danger', 'parked'],
    ]);
    // The case came from the park record the guard left: it opens already parked.
    const { id } = await env.sessionByTask('parked-call');
    const opened = env.events(['case.opened']).filter((event) => event.sessionId === id);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.payload).toMatchObject({ kind: 'danger', state: 'parked', origin: 'spool' });
  });
});

// Slow: the asker notices the restart at its next poll (up to POLL_S).
test.describe('restart during a hold', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(180_000);
  const scenarios = { 'held-call': dangerScenario(1) };

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch(scenarios);
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('app restarted during a hold: the asker rejoins, the card shows the full command', async () => {
    await env.startSession('held-call');
    await openSession('held-call');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card().getByRole('region', { name: 'Command' })).toHaveText(FORCE_PUSH);
    const before = await env.cases('held-call');
    expect(before).toHaveLength(1);
    const firstCase = before[0]?.id;

    await env.close();
    await env.launch(scenarios);
    await openSession('held-call');

    // The asker rejoins at its next poll: the same case, the full command again.
    await expect
      .poll(async () => (await env.cases('held-call')).map((c) => [c.id, c.state]), {
        timeout: 90_000,
      })
      .toEqual([[firstCase, 'open']]);
    await expect(card().getByRole('region', { name: 'Command' })).toHaveText(FORCE_PUSH);
    await expect(card()).not.toContainText('Secret values in the command are hidden');
    // One case for the whole call: opened before the restart, joined by the asker after it.
    const { id } = await env.sessionByTask('held-call');
    const events = env
      .events()
      .filter((event) => event.sessionId === id && event.type.startsWith('case.'));
    expect(events.map((event) => event.type)).toEqual(['case.opened', 'case.joined']);
    expect(events[1]?.payload).toMatchObject({ caseId: firstCase, reason: 'asker' });
    expect(env.ranCommands('held-call')).toEqual([]);

    await hold(card().getByRole('button', { name: /Hold to allow once/ }), 1_300);
    await expect
      .poll(() => env.ranCommands('held-call'), { timeout: 30_000 })
      .toEqual([FORCE_PUSH]);
  });
});

/** Three auto-mode blocks in a row (auto mode pauses) and no Stop, so every case stays open. */
const PAUSED_SCENARIO = {
  steps: [
    { at: 0, state: 'working', status: 'busy', output: '● Checking upload\r\n' },
    ...[100, 150, 200].map((at) => ({
      at,
      ask: { event: 'PermissionDenied', fixture: 'PermissionDenied.classifier' },
    })),
    { at: 250, state: 'done', status: 'idle', output: '● Auto mode paused.\r\n' },
  ],
};

/** The kind words of the inbox rows, top to bottom, the same word once in a row. */
async function inboxKinds(): Promise<string[]> {
  const rows = page().getByRole('listbox', { name: 'Cases' }).getByRole('option');
  const kinds = (await rows.allInnerTexts()).map((text) => text.split('\n')[0] ?? '');
  return kinds.filter((kind, index) => kind !== kinds[index - 1]);
}

test.describe('inbox order', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch({
      'order-perm': 'permission',
      'order-question': 'question',
      'order-danger': dangerScenario(1),
      'order-block': 'auto-block',
      'order-paused': PAUSED_SCENARIO,
    });
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('inbox order: danger, permission, question, auto-block, auto-paused', async () => {
    // Started in this order, so permission is older than question (same rank, longest wait first).
    const order: [string, 'auto' | 'manual'][] = [
      ['order-perm', 'manual'],
      ['order-question', 'manual'],
      ['order-danger', 'manual'],
      ['order-block', 'auto'],
      ['order-paused', 'auto'],
    ];
    for (const [task, mode] of order) {
      await env.startSession(task, { mode });
      await expect
        .poll(async () => (await env.cases(task)).length, { timeout: 20_000 })
        .toBeGreaterThan(0);
    }
    // The paused session's three blocks and its pause case.
    await expect
      .poll(async () => (await env.cases('order-paused')).length, { timeout: 20_000 })
      .toBe(4);
    await page()
      .getByRole('button', { name: /^Inbox/ })
      .click();
    await expect
      .poll(inboxKinds, { timeout: 15_000 })
      .toEqual([
        'Danger',
        'Permission',
        'Question',
        'Blocked by auto mode',
        'Auto mode may be paused',
      ]);
    // Danger, permission, question and the one block wait for the user; the pause and the
    // blocks that led to it are for information only.
    const inbox = page().getByRole('region', { name: 'Inbox' });
    await expect(inbox).toContainText('Needs you · 4');
    await expect(inbox).toContainText('For your information');
    await expect(page().getByRole('listbox', { name: 'Cases' }).getByRole('option')).toHaveCount(8);
  });
});

test.describe('auto-block without its command', () => {
  test.describe.configure({ mode: 'serial' });
  const scenarios = { 'seeded-block': 'basic' };

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch(scenarios);
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  test('auto-block card without command shows Dismiss and no Allow once', async () => {
    await env.startSession('seeded-block', { mode: 'auto' });
    const session = await env.sessionByTask('seeded-block');
    // The first run's turn has ended: a Stop arriving after the relaunch would close the
    // seeded block as `turn-stopped`.
    await expect
      .poll(
        () =>
          env
            .events(['hook.received'])
            .some((e) => e.sessionId === session.id && e.payload['hookEventName'] === 'Stop'),
        { timeout: 20_000 },
      )
      .toBe(true);
    await env.close();
    // A block logged in the old shape (A1): no text, no `allowRefused`, as a spooled
    // PermissionDenied or a log written before the fix leaves it.
    const caseId = randomUUID();
    const toolUseId = 'toolu_seeded_block';
    const payload: CaseOpenedPayload = {
      caseId,
      sessionId: session.id,
      projectId: session.projectId,
      kind: 'auto-block',
      key: caseKeyString({
        sessionId: session.id,
        kind: 'auto-block',
        toolUseId,
        inputHash: sha256Hex(''),
        cwd: session.worktreePath,
      }),
      toolName: 'Bash',
      toolUseId,
      inputHash: sha256Hex(''),
      cwd: session.worktreePath,
      redactedText: null,
      facts: {
        title: 'Blocked by auto mode',
        description: null,
        ruleIds: [],
        category: 'Irreversible local deletion',
        outsideWorktree: false,
        hiddenCharCount: 0,
        questions: null,
        suggestedRule: null,
        shellFlags: null,
        waitUntil: null,
      },
      counted: true,
      state: 'open',
      origin: 'derived',
    };
    const store = openStore(join(env.stateDir, 'state.db'));
    try {
      store.append({
        id: randomUUID(),
        type: 'case.opened',
        at: new Date().toISOString(),
        sessionId: session.id,
        projectId: session.projectId,
        payload,
      });
    } finally {
      store.close();
    }

    await env.launch(scenarios);
    await openSession('seeded-block');
    await expect(card()).toBeVisible({ timeout: 20_000 });
    await expect(card()).toContainText('Blocked by auto mode');
    await expect(card().getByRole('button', { name: 'Dismiss' })).toBeVisible();
    await expect(card().getByRole('button', { name: /Allow once/ })).toHaveCount(0);
    await expect(card().getByRole('region', { name: 'Command' })).toHaveCount(0);
    // Every decision the page sends: Enter must send none, Dismiss exactly one.
    const posts: string[] = [];
    page().on('request', (request) => {
      if (request.url().endsWith('/decision')) posts.push(request.postData() ?? '');
    });
    // Enter has nothing to allow: the case stays open.
    await card().focus();
    await page().keyboard.press('Enter');
    expect((await env.cases('seeded-block')).map((c) => [c.id, c.state])).toEqual([
      [caseId, 'open'],
    ]);
    expect(env.events(['case.decided'])).toHaveLength(0);
    await card().getByRole('button', { name: 'Dismiss' }).click();
    await expect
      .poll(async () => (await env.cases('seeded-block')).find((c) => c.id === caseId)?.state, {
        timeout: 15_000,
      })
      .toBe('decided');
    expect(env.events(['case.decided']).map((e) => e.payload['decision'])).toEqual([
      { kind: 'dismiss' },
    ]);
    // A request Enter sent would have gone out before the Dismiss click.
    expect(posts.map((body) => (JSON.parse(body) as { decision: unknown }).decision)).toEqual([
      { kind: 'dismiss' },
    ]);
  });
});

test.describe('permission past its deadline', () => {
  test.describe.configure({ mode: 'serial' });
  const scenarios = { 'late-perm': 'basic', 'late-key': 'basic' };

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch(scenarios);
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  /** Opens a permission case past its deadline whose card still offers Allow once. */
  async function openLateCase(task: string): Promise<string> {
    await env.startSession(task);
    const session = await env.sessionByTask(task);
    // The first run's turn has ended: a late Stop would close the case.
    await expect
      .poll(
        () =>
          env
            .events(['hook.received'])
            .some((e) => e.sessionId === session.id && e.payload['hookEventName'] === 'Stop'),
        { timeout: 20_000 },
      )
      .toBe(true);
    // The page's clock runs behind the app's, so the card still offers its buttons: the click of
    // a user whose card has not ticked past the deadline yet. The reload makes it count.
    const deadline = Date.now() - 1_000;
    await page().clock.setFixedTime(deadline - 60_000);
    await page().reload();
    await expect(page().getByRole('contentinfo')).toContainText('API connected', {
      timeout: 20_000,
    });
    // The request a hook helper sends, with a deadline that has passed (a real wait is 570 s).
    // The app has not restarted, so no rejoin window runs and nothing closes the case.
    const input = { command: 'npm test' };
    const request: OpenCaseRequest = {
      v: 1,
      kind: 'permission',
      sessionId: session.id,
      via: 'helper',
      toolUseId: null,
      tool: 'Bash',
      input,
      inputHash: hashToolInput('Bash', input),
      cwd: session.worktreePath,
      askerNonce: randomUUID().replaceAll('-', ''),
      commandFull: input.command,
      commandRedacted: null,
      description: null,
      ruleIds: [],
      permissionSuggestions: [],
      questions: null,
      deadlineAt: new Date(deadline).toISOString(),
      lookupOnly: false,
    };
    const { baseUrl } = await page().evaluate(() =>
      (window as unknown as { orchtopus: PreloadApi }).orchtopus.connection(),
    );
    const hookToken = readFileSync(join(env.stateDir, 'secret', `hook-${session.id}`), 'utf8');
    const opened = await fetch(`${baseUrl}/v1/cases`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hookToken.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
    });
    expect(opened.status).toBe(200);
    const { caseId } = (await opened.json()) as { caseId: string };
    await openSession(task);
    await expect(card()).toBeVisible({ timeout: 20_000 });
    return caseId;
  }

  test('permission case past its deadline: a click via the API, the card shows the line', async () => {
    const caseId = await openLateCase('late-perm');
    const refused = page().waitForResponse((res) => res.url().endsWith('/decision'));
    await card()
      .getByRole('button', { name: /^Allow once/ })
      .click();
    const response = await refused;
    expect(response.status()).toBe(409);
    expect(await response.json()).toEqual({
      error: 'The wait ended before your answer arrived. Answer in the terminal.',
      code: 'wait-ended',
    });

    const expectRefused = async (): Promise<void> => {
      await expect(card().getByRole('alert')).toHaveText(
        'The wait ended before your answer arrived. Answer in the terminal.',
      );
      await expect(card().getByRole('button')).toHaveCount(1);
      await expect(card().getByRole('button', { name: /^Open terminal/ })).toBeVisible();
    };
    await expectRefused();
    await expect(card().getByRole('button', { name: /^Open terminal/ })).toBeFocused();
    expect(env.events(['case.decided'])).toHaveLength(0);
    expect((await env.cases('late-perm')).map((c) => [c.id, c.state])).toEqual([[caseId, 'open']]);

    // The case knows it, not only the card: a fresh page offers no Allow again.
    await page().reload();
    await openSession('late-perm');
    await expectRefused();
  });

  test('a key held across the refusal never presses Open terminal', async () => {
    await openLateCase('late-key');
    const keyboard = page().keyboard;
    const open = card().getByRole('button', { name: /^Open terminal/ });
    await card()
      .getByRole('button', { name: /^Allow once/ })
      .focus();
    // Enter goes down once and stays down: every further `down` is a key repeat.
    await keyboard.down('Enter');
    await expect(open).toBeFocused();
    for (let repeat = 0; repeat < 5; repeat++) await keyboard.down('Enter');
    await page().waitForTimeout(500);
    await expect(open).toBeFocused();
    await keyboard.up('Enter');
    // Space clicks a button when it goes up: held from before the button got the focus.
    await open.evaluate((element) => {
      (element as HTMLElement).blur();
    });
    await keyboard.down('Space');
    await open.focus();
    for (let repeat = 0; repeat < 5; repeat++) await keyboard.down('Space');
    await keyboard.up('Space');
    await page().waitForTimeout(500);
    await expect(open).toBeFocused();
    expect(env.events(['case.decided'])).toHaveLength(0);
    // A fresh press still opens the terminal.
    await keyboard.press('Enter');
    await expect(page().locator('.xterm textarea')).toBeFocused();
  });
});

test.describe('quit sheet', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    env = await createNeedsYouApp();
    await env.launch({ 'quit-perm': 'permission', 'quit-question': 'question' });
  });

  test.afterAll(async () => {
    await disposeEnv();
  });

  /** A close of the window, as the title bar's close button does. */
  async function closeWindow(): Promise<void> {
    await env.app().evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.close();
    });
  }

  test('quit sheet: "2 cases wait", Stay is the default for Enter and Esc, Quit anyway quits', async () => {
    await env.startSession('quit-perm');
    await env.startSession('quit-question');
    await expect.poll(async () => (await env.cases()).length, { timeout: 20_000 }).toBe(2);
    await expect(page().getByRole('banner')).toContainText('2 sessions need you');

    const sheet = page().getByRole('dialog', { name: 'Quit Orchtopus?' });
    // Enter is Stay: the sheet goes, the window and the cases stay.
    await closeWindow();
    await expect(sheet).toContainText('2 cases wait.');
    await expect(sheet.getByRole('button', { name: /^Stay/ })).toBeFocused();
    await page().keyboard.press('Enter');
    await expect(sheet).toHaveCount(0);
    expect(env.app().windows()).toHaveLength(1);

    // Esc is Stay as well.
    await closeWindow();
    await expect(sheet).toContainText('2 cases wait.');
    await expect(sheet.getByRole('button', { name: /^Stay/ })).toBeFocused();
    await page().keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    expect(env.app().windows()).toHaveLength(1);
    expect(await env.cases()).toHaveLength(2);

    // Quit anyway ends the app. The sessions go on (the case waits are theirs, not the app's).
    await closeWindow();
    await sheet.getByRole('button', { name: 'Quit anyway' }).click();
    const child = env.app().process();
    await expect
      .poll(() => child.exitCode !== null || child.signalCode !== null, {
        timeout: 20_000,
      })
      .toBe(true);
  });
});
