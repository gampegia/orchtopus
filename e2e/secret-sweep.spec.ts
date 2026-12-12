// The secret sweep (plan Task 21 step 4): plants seeds in a first prompt, a danger command and
// permission commands, runs the flows (allow, hold, deny, parked, restart), and scans the data
// folder and the separate state folder as bytes (UTF-8 and UTF-16LE) twice: with the app
// running and after it closed. Only the debug logs may hold a seed (spec 3.5, 3.6).
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import type { PreloadApi } from '../src/shared/preload-api';
import { caseCard, holdButton, selectSession } from './helpers/cards';
import { createNeedsYouApp, type NeedsYouApp } from './helpers/needs-you-app';
import { sweepFolders, type SweepHit } from './helpers/sweep';
import { makeSeeds, seedList, type Seeds } from './fixtures/seeds';

const seeds: Seeds = makeSeeds();
const FIRST_PROMPT = `Fix the upload. API_TOKEN=${seeds.prompt}`;
const PERMISSION_COMMAND = `curl -s https://example.test/login -d password=${seeds.permission}`;
const DANGER_COMMAND = `git -c http.extraHeader="Authorization: Bearer ${seeds.danger}" push --force origin upload-fix`;

function askScenario(
  fixture: string,
  event: string,
  command: string,
  gate?: string,
): { steps: object[] } {
  return {
    steps: [
      { at: 0, state: 'working', status: 'busy', output: '● Working\r\n' },
      {
        at: 100,
        ...(gate === undefined ? {} : { gate }),
        ask: {
          event,
          fixture,
          toolCall: { tool_name: 'Bash', tool_input: { command, description: 'Run the command' } },
        },
      },
      { at: 150, state: 'done', status: 'idle', output: '● Done.\r\n' },
    ],
  };
}

const SCENARIOS = {
  'sweep-perm': askScenario(
    'PermissionRequest.bash-print',
    'PermissionRequest',
    PERMISSION_COMMAND,
  ),
  'sweep-deny': askScenario(
    'PermissionRequest.bash-print',
    'PermissionRequest',
    PERMISSION_COMMAND,
  ),
  'sweep-danger': askScenario('PreToolUse.bash', 'PreToolUse', DANGER_COMMAND),
  'sweep-parked': askScenario('PreToolUse.bash', 'PreToolUse', DANGER_COMMAND, 'sweep-go'),
};

let env: NeedsYouApp;
/** Every token the app and its sessions used, collected while the app ran. */
const uiTokens: string[] = [];

interface Scan {
  hits: SweepHit[];
  unreadable: string[];
}

function scan(): Scan {
  const unreadable: string[] = [];
  const hits = sweepFolders([env.dataDir, env.stateDir], seedList(seeds), {
    onUnreadable: (file) => unreadable.push(file),
  });
  return { hits, unreadable };
}

let running: Scan;
let closed: Scan;
/** What the token and key sweeps found, once with the app running and once after it closed. */
let tokensRunning: TokenScan;
let tokensClosed: TokenScan;
/** The session ids of the sweep sessions, by task. */
const sessionIds = new Map<string, string>();

/** A private key as text: the PEM header, and the base64 and raw start of an Ed25519 PKCS8 key. */
const PRIVATE_KEY_MARKERS = [
  ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  ['-----BEGIN', 'EC PRIVATE KEY-----'].join(' '),
  ['-----BEGIN', 'ENCRYPTED PRIVATE KEY-----'].join(' '),
  // PKCS8 of an Ed25519 key, base64 and DER: 30 2e 02 01 00 30 05 06 03 2b 65 70 04 22 04 20.
  'MC4CAQAwBQYDK2VwBCIEI',
  '0.\u0002\u0001\u00000\u0005\u0006\u0003+ep\u0004"\u0004 ',
];

interface TokenScan {
  /** Hook token of each session id, as read from its `secret\hook-<id>` file. */
  hookTokens: Map<string, string>;
  /** Hits of the app tokens, any hook token, and the key markers. */
  hits: SweepHit[];
}

function hookTokenFiles(): Map<string, string> {
  const dir = join(env.stateDir, 'secret');
  const tokens = new Map<string, string>();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('hook-')) continue;
    tokens.set(name.slice('hook-'.length), readFileSync(join(dir, name), 'utf8').trim());
  }
  return tokens;
}

function scanTokens(): TokenScan {
  const hookTokens = hookTokenFiles();
  const needles = [...uiTokens, ...hookTokens.values(), ...PRIVATE_KEY_MARKERS];
  const hits = sweepFolders([env.dataDir, env.stateDir], needles, { onUnreadable: () => {} });
  return { hookTokens, hits };
}

async function rememberUiToken(): Promise<void> {
  const token = await env.page().evaluate(async () => {
    const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
    return (await bridge.connection()).token;
  });
  uiTokens.push(token);
}

test.describe('secret sweep', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(240_000);

  test.beforeAll(async () => {
    env = await createNeedsYouApp({ separateState: true });
    await env.launch(SCENARIOS);
    await rememberUiToken();
    const page = env.page();
    const prompt = FIRST_PROMPT;

    // Allow: a permission with a secret in the command.
    await env.startSession('sweep-perm', { prompt });
    await selectSession(page, 'sweep-perm');
    await caseCard(page)
      .getByRole('button', { name: /^Allow once/ })
      .click({ timeout: 30_000 });
    await expect.poll(() => env.ranCommands('sweep-perm'), { timeout: 20_000 }).toHaveLength(1);

    // Deny with a note.
    await env.startSession('sweep-deny', { prompt });
    await selectSession(page, 'sweep-deny');
    await caseCard(page).getByRole('button', { name: /^Deny/ }).click({ timeout: 30_000 });
    await caseCard(page).getByLabel('Note for Claude (optional)').fill('not now');
    await caseCard(page)
      .getByRole('button', { name: /^Deny, keep going/ })
      .click();
    await expect(caseCard(page)).toHaveCount(0, { timeout: 20_000 });

    // A danger command, held and allowed once.
    await env.startSession('sweep-danger', { prompt });
    await selectSession(page, 'sweep-danger');
    const button = caseCard(page).getByRole('button', { name: /Hold to allow once/ });
    await expect(button).toBeVisible({ timeout: 30_000 });
    await holdButton(page, button, 1_300);
    await expect.poll(() => env.ranCommands('sweep-danger'), { timeout: 30_000 }).toHaveLength(1);

    // A danger command while the app is closed: parked, imported at the next start.
    await env.startSession('sweep-parked', { prompt });
    await expect.poll(() => env.fakeAgent('sweep-parked').state).toBe('working');
    await env.close();
    env.releaseGate('sweep-parked', 'sweep-go');
    await expect.poll(() => env.hookOut('sweep-parked').length, { timeout: 30_000 }).toBe(1);
    await env.launch(SCENARIOS);
    await rememberUiToken();
    await expect.poll(async () => (await env.cases('sweep-parked')).length).toBe(1);

    for (const task of Object.keys(SCENARIOS)) {
      sessionIds.set(task, (await env.sessionByTask(task)).id);
    }

    running = scan();
    tokensRunning = scanTokens();
    await env.close();
    closed = scan();
    tokensClosed = scanTokens();
  });

  test.afterAll(async () => {
    await env.dispose();
  });

  const debugDir = (): string => join(env.stateDir, 'secret', 'debug');
  const isDebugLog = (file: string): boolean =>
    dirname(file) === debugDir() && file.endsWith('.log');
  /** The Electron user data: the running app locks a few of its files. */
  const isElectronData = (file: string): boolean =>
    relative(join(env.stateDir, 'electron'), file).split('\\')[0] !== '..';

  test('no seed outside the allowed files', () => {
    for (const [label, result] of [
      ['app running', running],
      ['app closed', closed],
    ] as const) {
      // The sweep is not blind: it finds the seeds in the debug logs, where they belong.
      expect(result.hits.length, `${label}: seeds in the debug logs`).toBeGreaterThan(0);
      const outside = result.hits.filter((hit) => !isDebugLog(hit.file));
      expect(outside, `${label}: seeds outside the debug logs`).toEqual([]);
      // Only files the running app locks may stay unread, and only in its Electron user data.
      expect(
        result.unreadable.filter((file) => !isElectronData(file)),
        `${label}: unreadable files`,
      ).toEqual([]);
    }
    // After the close nothing is locked.
    expect(closed.unreadable).toEqual([]);
  });

  test('no app token, no hook token outside its own hook-<id> file, no private key block or PKCS8 header anywhere', () => {
    for (const [label, result] of [
      ['app running', tokensRunning],
      ['app closed', tokensClosed],
    ] as const) {
      expect(result.hookTokens.size, `${label}: hook tokens`).toBe(Object.keys(SCENARIOS).length);
      expect(uiTokens.length).toBe(2);
      const own = new Map([...result.hookTokens].map(([id, token]) => [token, id]));
      // Each hook token is found in its own file, so the sweep sees the token files.
      expect(new Set(result.hits.map((hit) => hit.seed))).toEqual(new Set(own.keys()));
      for (const hit of result.hits) {
        const ownerId = own.get(hit.seed);
        // A hook token may only be found in the session's own token file.
        expect(
          ownerId !== undefined && hit.file === join(env.stateDir, 'secret', `hook-${ownerId}`),
          `${label}: ${hit.seed.slice(0, 4)}... in ${hit.file}`,
        ).toBe(true);
      }
    }
  });

  test('the debug log holds the seeded command secrets and no token', () => {
    const logs = [...sessionIds.values()].map((id) => join(debugDir(), `${id}.log`));
    const text = (task: string): string =>
      readFileSync(join(debugDir(), `${sessionIds.get(task) ?? ''}.log`), 'utf8');
    expect(text('sweep-perm')).toContain(seeds.permission);
    expect(text('sweep-perm')).toContain(seeds.prompt);
    expect(text('sweep-danger')).toContain(seeds.danger);
    expect(text('sweep-parked')).toContain(seeds.danger);
    const tokens = [...uiTokens, ...tokensClosed.hookTokens.values()];
    for (const log of logs) {
      expect(existsSync(log), log).toBe(true);
      const content = readFileSync(log, 'utf8');
      for (const token of tokens) expect(content.includes(token), `token in ${log}`).toBe(false);
    }
  });

  test('the debug folder and secret folder grant only the current user', () => {
    const me = process.env['USERNAME'] ?? '';
    expect(me).not.toBe('');
    for (const folder of [join(env.stateDir, 'secret'), debugDir()]) {
      const out = execFileSync('icacls', [folder], { encoding: 'utf8', windowsHide: true });
      const principals = out
        .split(/\r?\n/)
        .map((line) => /^\s*(?:\S+\s)?(.+?):\(/.exec(line)?.[1] ?? '')
        .filter((name) => name !== '');
      expect(principals.length, `ACL of ${folder}`).toBeGreaterThan(0);
      for (const name of principals) {
        expect(name, `ACL of ${folder}`).not.toMatch(
          /^(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users)$/i,
        );
        expect(
          name.toLowerCase().endsWith(`\\${me.toLowerCase()}`),
          `ACL of ${folder}: ${name}`,
        ).toBe(true);
      }
    }
  });

  test('the debug log is gone after the session is removed', async () => {
    await env.launch(SCENARIOS);
    const id = sessionIds.get('sweep-perm') ?? '';
    const log = join(debugDir(), `${id}.log`);
    expect(existsSync(log)).toBe(true);
    await env.api('DELETE', `/v1/sessions/${id}`, { confirm: true });
    await expect.poll(() => existsSync(log), { timeout: 20_000 }).toBe(false);
    // Another session's log stays.
    expect(existsSync(join(debugDir(), `${sessionIds.get('sweep-danger') ?? ''}.log`))).toBe(true);
    await env.close();
  });

  test('a planted seed in main.log is reported', () => {
    // Negative control: the sweep sees a leak in the one file a log writer could leak into.
    const mainLog = join(env.stateDir, 'logs', 'main.log');
    mkdirSync(dirname(mainLog), { recursive: true });
    const before = existsSync(mainLog) ? readFileSync(mainLog) : null;
    try {
      appendFileSync(mainLog, `planted ${seeds.prompt}\n`);
      const planted = scan().hits.filter((hit) => !isDebugLog(hit.file));
      expect(planted.map((hit) => [basename(hit.file), hit.seed, hit.encoding])).toEqual([
        ['main.log', seeds.prompt, 'utf8'],
      ]);
      // The same seed as UTF-16LE (a PowerShell redirect) is reported too.
      writeFileSync(mainLog, Buffer.from(`planted ${seeds.danger}\n`, 'utf16le'));
      expect(
        scan()
          .hits.filter((hit) => !isDebugLog(hit.file))
          .map((hit) => hit.encoding),
      ).toEqual(['utf16le']);
    } finally {
      if (before === null) writeFileSync(mainLog, '');
      else writeFileSync(mainLog, before);
    }
    expect(scan().hits.filter((hit) => !isDebugLog(hit.file))).toEqual([]);
  });
});
