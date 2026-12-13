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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import { HOOK_TOKEN_PATTERN } from '../src/shared/capabilities';
import type { PreloadApi } from '../src/shared/preload-api';
import { caseCard, holdButton, selectSession } from './helpers/cards';
import { createNeedsYouApp, type NeedsYouApp } from './helpers/needs-you-app';
import { sweepFolders, type SweepHit } from './helpers/sweep';
import { makeSeeds, type Seeds } from './fixtures/seeds';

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
/** Every UI token the app handed to its page, one per app start. Dead once the app exits. */
const uiTokens: string[] = [];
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

/** What a sweep looks for. A failed assertion prints the label and the file, never the value. */
interface Needle {
  label: string;
  value: string;
  /** The one file the value may be in (a hook token in its own file); none for the others. */
  allowedIn?: string;
}

interface Found {
  /** The folder tag and the path below it, for messages. */
  file: string;
  label: string;
  encoding: SweepHit['encoding'];
  needle: Needle;
  abs: string;
}

interface Scan {
  hits: Found[];
  unreadable: string[];
}

/** The folders a sweep covers: both app folders, the demo repository and its remote. */
function roots(extra: Record<string, string> = {}): Record<string, string> {
  return {
    data: env.dataDir,
    state: env.stateDir,
    repo: env.repo.root,
    remote: env.repo.remote,
    ...extra,
  };
}

function tagged(rootMap: Record<string, string>, file: string): string {
  for (const [tag, root] of Object.entries(rootMap)) {
    const rel = relative(root, file);
    if (!rel.startsWith('..')) return `${tag}:${rel}`;
  }
  return file;
}

function sweep(rootMap: Record<string, string>, needles: Needle[]): Scan {
  const byValue = new Map(needles.map((needle) => [needle.value, needle]));
  const unreadable: string[] = [];
  const hits = sweepFolders(Object.values(rootMap), [...byValue.keys()], {
    onUnreadable: (file) => unreadable.push(file),
  });
  return {
    unreadable,
    hits: hits.map((hit) => {
      const needle = byValue.get(hit.seed) as Needle;
      return {
        file: tagged(rootMap, hit.file),
        label: needle.label,
        encoding: hit.encoding,
        needle,
        abs: hit.file,
      };
    }),
  };
}

/** What an assertion may print: where and which needle, in a stable order. */
function shown(hits: Found[]): { file: string; label: string }[] {
  return hits
    .map(({ file, label }) => ({ file, label }))
    .sort((x, y) => (x.file + x.label < y.file + y.label ? -1 : 1));
}

/** A seed in full and its random tail without the label (a log may cut the label off). */
function seedNeedles(): Needle[] {
  const entries: [string, string][] = [
    ['prompt', seeds.prompt],
    ['danger', seeds.danger],
    ['perm', seeds.permission],
  ];
  return entries.flatMap(([name, value]) => [
    { label: `seed:${name}`, value },
    { label: `seed:${name}:tail`, value: value.slice(name.length + 1) },
  ]);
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

/** Each token in full and its first and last 16 characters, so a cut or wrapped copy is found. */
function tokenNeedles(hookTokens: Map<string, string>): Needle[] {
  const out: Needle[] = [];
  const add = (label: string, token: string, allowedIn?: string): void => {
    for (const [suffix, value] of [
      ['', token],
      [':head', token.slice(0, 16)],
      [':end', token.slice(-16)],
    ] as const) {
      out.push({ label: label + suffix, value, ...(allowedIn === undefined ? {} : { allowedIn }) });
    }
  };
  uiTokens.forEach((token, index) => {
    add(`ui#${String(index)}`, token);
  });
  for (const [id, token] of hookTokens) {
    add(`hook:${id.slice(0, 8)}`, token, join(env.stateDir, 'secret', `hook-${id}`));
  }
  PRIVATE_KEY_MARKERS.forEach((value, index) => {
    out.push({ label: `key-marker#${String(index)}`, value });
  });
  return out;
}

function scanSeeds(): Scan {
  return sweep(roots(), seedNeedles());
}

/** Tokens also look in the Claude home: the fake's hook output, status line and terminal log. */
function scanTokens(): Scan & { hookTokens: Map<string, string> } {
  const hookTokens = hookTokenFiles();
  const scan = sweep(roots({ claude: env.claudeHome }), tokenNeedles(hookTokens));
  return { ...scan, hookTokens };
}

async function rememberUiToken(): Promise<void> {
  const token = await env.page().evaluate(async () => {
    const bridge = (window as unknown as { orchtopus: PreloadApi }).orchtopus;
    return (await bridge.connection()).token;
  });
  uiTokens.push(token);
}

let running: Scan;
let closed: Scan;
/** What the token and key sweeps found, once with the app running and once after it closed. */
let tokensRunning: Scan & { hookTokens: Map<string, string> };
let tokensClosed: Scan & { hookTokens: Map<string, string> };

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

    running = scanSeeds();
    tokensRunning = scanTokens();
    await env.close();
    closed = scanSeeds();
    tokensClosed = scanTokens();
  });

  test.afterAll(async () => {
    // A beforeAll that failed before the app existed leaves `env` unset: dispose what there is.
    const done = env as NeedsYouApp | undefined;
    env = undefined as unknown as NeedsYouApp;
    await done?.dispose();
  });

  const debugDir = (): string => join(env.stateDir, 'secret', 'debug');
  const isDebugLog = (file: string): boolean =>
    dirname(file) === debugDir() && file.endsWith('.log');
  /** The Electron user data: the running app locks a few of its files. */
  const isElectronData = (file: string): boolean =>
    !relative(join(env.stateDir, 'electron'), file).startsWith('..');

  /** Only the files the running app locks may stay unread, and after the close none. */
  function expectReadable(scan: Scan, appRunning: boolean, label: string): void {
    const rootMap = roots({ claude: env.claudeHome });
    const bad = scan.unreadable.filter((file) => !(appRunning && isElectronData(file)));
    expect(
      bad.map((file) => tagged(rootMap, file)),
      `${label}: unreadable files`,
    ).toEqual([]);
  }

  test('no seed outside the allowed files', () => {
    for (const [label, result, appRunning] of [
      ['app running', running, true],
      ['app closed', closed, false],
    ] as const) {
      // The sweep is not blind: it finds the seeds in the debug logs, where they belong.
      expect(result.hits.length, `${label}: seeds in the debug logs`).toBeGreaterThan(0);
      const outside = result.hits.filter((hit) => !isDebugLog(hit.abs));
      expect(shown(outside), `${label}: seeds outside the debug logs`).toEqual([]);
      expectReadable(result, appRunning, label);
    }
  });

  test('no app token, no hook token outside its own hook-<id> file, no private key block or PKCS8 header anywhere', () => {
    expect(uiTokens).toHaveLength(2);
    for (const [label, result, appRunning] of [
      ['app running', tokensRunning, true],
      ['app closed', tokensClosed, false],
    ] as const) {
      expect(result.hookTokens.size, `${label}: hook tokens`).toBe(Object.keys(SCENARIOS).length);
      // The sweep sees the token files: each hook token is found in its own.
      const found = new Set(
        result.hits.filter((hit) => !hit.label.includes(':', 5)).map((hit) => hit.label),
      );
      expect([...found].sort(), `${label}: the sweep sees the token files`).toEqual(
        [...result.hookTokens.keys()].map((id) => `hook:${id.slice(0, 8)}`).sort(),
      );
      // Every other hit is a leak: a token anywhere but its own file, or a key marker.
      const leaks = result.hits.filter((hit) => hit.needle.allowedIn !== hit.abs);
      expect(shown(leaks), `${label}: tokens and key markers outside their file`).toEqual([]);
      expectReadable(result, appRunning, label);
    }
  });

  test('the debug log holds the seeded command secrets and no token', () => {
    const text = (task: string): string =>
      readFileSync(join(debugDir(), `${sessionIds.get(task) ?? ''}.log`), 'utf8');
    expect(text('sweep-perm').includes(seeds.permission)).toBe(true);
    expect(text('sweep-perm').includes(seeds.prompt)).toBe(true);
    expect(text('sweep-danger').includes(seeds.danger)).toBe(true);
    expect(text('sweep-parked').includes(seeds.danger)).toBe(true);
    // The fake writes hook and status line output to the debug file as Claude Code does: a
    // token that reached a hook's stdout would be here.
    expect(text('sweep-perm')).toContain('hook output:');
    for (const result of [tokensRunning, tokensClosed]) {
      expect(shown(result.hits.filter((hit) => isDebugLog(hit.abs)))).toEqual([]);
    }
  });

  test('the debug folder and secret folder grant only the current user', () => {
    // The Windows tool by full path: Git Bash has its own `whoami` that prints the bare name.
    const system = process.env['SystemRoot'] ?? 'C:\\Windows';
    const me = execFileSync(join(system, 'System32', 'whoami.exe'), {
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    expect(me).toContain('\\');
    const secret = join(env.stateDir, 'secret');
    const targets = [
      secret,
      debugDir(),
      ...(existsSync(join(secret, 'backup')) ? [join(secret, 'backup')] : []),
      ...[...tokensClosed.hookTokens.keys()].map((id) => join(secret, `hook-${id}`)),
    ];
    expect(targets.length).toBeGreaterThan(Object.keys(SCENARIOS).length + 1);
    for (const target of targets) {
      const out = execFileSync('icacls', [target], { encoding: 'utf8', windowsHide: true });
      const principals = out
        .split(/\r?\n/)
        .map((line) => (line.startsWith(target) ? line.slice(target.length) : line).trim())
        .map((line) => /^(.+?):\(/.exec(line)?.[1] ?? '')
        .filter((name) => name !== '');
      const where = relative(env.stateDir, target);
      expect(principals.length, `ACL of ${where}`).toBeGreaterThan(0);
      // Not Everyone, Users, Authenticated Users, SYSTEM or Administrators: exactly this user.
      expect(
        principals.map((name) => name.toLowerCase()),
        `ACL of ${where}`,
      ).toEqual(principals.map(() => me.toLowerCase()));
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
    const outside = (): Found[] => scanSeeds().hits.filter((hit) => !isDebugLog(hit.abs));
    try {
      appendFileSync(mainLog, `planted ${seeds.prompt}\n`);
      const planted = outside();
      expect(planted.map((hit) => [basename(hit.abs), hit.encoding])).toEqual([
        ['main.log', 'utf8'],
        ['main.log', 'utf8'],
      ]);
      // The full seed and its tail without the label.
      expect(planted.map((hit) => hit.label).sort()).toEqual(['seed:prompt', 'seed:prompt:tail']);
      // The same seed as UTF-16LE (a PowerShell redirect) is reported too.
      writeFileSync(mainLog, Buffer.from(`planted ${seeds.danger}\n`, 'utf16le'));
      expect(outside().map((hit) => hit.encoding)).toEqual(['utf16le', 'utf16le']);
    } finally {
      writeFileSync(mainLog, before ?? '');
    }
    expect(shown(outside())).toEqual([]);

    // The token sweep looks into the Claude home and the repository as well: a token copied
    // there (the fake's output files, a worktree) is reported, with the label and not the value.
    // The token of a session that still exists, read from its file now: the test before removed
    // `sweep-perm` and its token file, so a token captured earlier may have no needle any more.
    const liveId = sessionIds.get('sweep-danger') ?? '';
    const token = hookTokenFiles().get(liveId) ?? '';
    // A boolean, so a failure never prints the token.
    expect(HOOK_TOKEN_PATTERN.test(token), 'sweep-danger has a hook token file').toBe(true);
    const planted = [join(env.claudeHome, 'planted.txt'), join(env.repo.root, 'planted.txt')];
    try {
      for (const file of planted) writeFileSync(file, `copy: ${token}\n`);
      const leaks = scanTokens().hits.filter((hit) => hit.needle.allowedIn !== hit.abs);
      expect(shown(leaks).map((hit) => hit.file)).toEqual(
        expect.arrayContaining(['claude:planted.txt', 'repo:planted.txt']),
      );
    } finally {
      for (const file of planted) rmSync(file, { force: true });
    }
    expect(shown(scanTokens().hits.filter((hit) => hit.needle.allowedIn !== hit.abs))).toEqual([]);
  });
});
