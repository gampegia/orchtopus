// K7 build step: picks recorded payloads, replaces private parts, writes the fixtures and index.json.
// Called by `node k7-record-fixtures.mjs build`.
//
// Replacements (applied to the raw text, so the recorded formatting stays):
//   the repo path and its project-folder encoding   -> C:\work\acme-app, C--work-acme-app
//   the rest of the scratch folder                  -> C:\work
//   the home path and the user name                 -> C:\Users\demo, demo
//   the machine name                                -> DEMO-PC
//   the per-user hash in <temp>\claude\<hash>       -> 0123456789abcdef
//   UUIDs and toolu_ ids                            -> fixed ids in order of first appearance, per file
//   background task ids                             -> bdemo0001, ...
// Each fixture also gets a `.bom.json` (UTF-8 BOM in front) and a `.crlf.json` (pretty-printed, CRLF line
// ends, trailing CRLF) variant. The real CLI sent neither in any recorded payload (the stand-in checks every
// payload), so the variants are marked `synthetic-variant`.
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  HOME,
  TEST_REPO,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from './k-lib.mjs';

/** [fixture case name, session, hook event, tool name or '' for none, nth match (1-based), extra filter] */
const PICKS = [
  ['SessionStart', 'print', 'p1', 'SessionStart', '', 1],
  ['SessionStart', 'interactive', 'i1', 'SessionStart', '', 1],
  ['UserPromptSubmit', 'prompt', 'p1', 'UserPromptSubmit', '', 1],
  ['PreToolUse', 'bash', 'p1', 'PreToolUse', 'Bash', 1],
  ['PreToolUse', 'bash-timeout', 'p2', 'PreToolUse', 'Bash', 1],
  ['PreToolUse', 'bash-auto-mode', 'p3', 'PreToolUse', 'Bash', 1],
  ['PreToolUse', 'edit', 'p2', 'PreToolUse', 'Edit', 1],
  ['PreToolUse', 'ask-user-question', 'i1', 'PreToolUse', 'AskUserQuestion', 1],
  ['PreToolUse', 'skill', 'p7', 'PreToolUse', 'Skill', 1],
  ['PermissionRequest', 'bash-interactive', 'i1', 'PermissionRequest', 'Bash', 1],
  ['PermissionRequest', 'bash-print', 'p1', 'PermissionRequest', 'Bash', 1],
  ['PermissionRequest', 'edit', 'p2', 'PermissionRequest', 'Edit', 1],
  ['PermissionRequest', 'ask-user-question', 'i1', 'PermissionRequest', 'AskUserQuestion', 1],
  ['PermissionRequest', 'ask-rule-auto-mode', 'p3', 'PermissionRequest', 'Bash', 1],
  ['PostToolUse', 'bash', 'p1', 'PostToolUse', 'Bash', 1],
  ['PostToolUse', 'bash-background', 'p5', 'PostToolUse', 'Bash', 1],
  ['PostToolUse', 'ask-user-question', 'i1', 'PostToolUse', 'AskUserQuestion', 1],
  ['PostToolUseFailure', 'bash-exit-2', 'p1', 'PostToolUseFailure', 'Bash', 1],
  ['PermissionDenied', 'classifier', 'p4', 'PermissionDenied', 'Bash', 1],
  ['Stop', 'final', 'p1', 'Stop', '', 1],
  ['Stop', 'background-task-running', 'p5', 'Stop', '', 1],
  ['Stop', 'interactive', 'i1', 'Stop', '', 1],
  ['StopFailure', 'invalid-request', 'p6', 'StopFailure', '', 1],
  [
    'Notification',
    'permission-prompt',
    'i1',
    'Notification',
    '',
    1,
    (j) => j.notification_type === 'permission_prompt',
  ],
  [
    'Notification',
    'idle-prompt',
    'i1',
    'Notification',
    '',
    1,
    (j) => j.notification_type === 'idle_prompt',
  ],
  ['MessageDisplay', 'assistant-text', 'p1', 'MessageDisplay', '', 1],
  ['MessageDisplay', 'interactive', 'i1', 'MessageDisplay', '', 1],
  ['PreSkillShellCommand', 'skill-bash-first', 'p7', 'PreSkillShellCommand', 'Bash', 1],
  ['PreSkillShellCommand', 'skill-bash-second', 'p7', 'PreSkillShellCommand', 'Bash', 2],
  ['SessionEnd', 'print', 'p1', 'SessionEnd', '', 1],
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bs2 = (p) => p.replaceAll('\\', '\\\\'); // JSON-escaped backslashes

export function sanitize(text, { backgroundIds = [] } = {}) {
  const user = userInfo().username;
  const homeFwd = HOME.replaceAll('\\', '/');
  const repoWin = TEST_REPO;
  const repoFwd = TEST_REPO.replaceAll('\\', '/');
  const spikeRootWin = join(TEST_REPO, '..');
  const spikeRootFwd = spikeRootWin.replaceAll('\\', '/');
  let t = text;
  const rep = (from, to) => {
    t = t.replace(new RegExp(esc(from), 'gi'), () => to);
  };
  // Repo and scratch paths first (they sit under the home folder).
  rep(bs2(repoWin), 'C:\\\\work\\\\acme-app');
  rep(repoWin, 'C:\\work\\acme-app');
  rep(repoFwd, 'C:/work/acme-app');
  rep(
    repoFwd.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`),
    '/c/work/acme-app',
  );
  rep(
    homeFwd.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`) +
      '/AppData/Local/Temp/orchtopus-spike-m2open',
    '/c/work/scratch',
  );
  rep(
    bs2(join(HOME, 'AppData', 'Local', 'Temp', 'orchtopus-spike-m2open')),
    'C:\\\\work\\\\scratch',
  );
  rep(join(HOME, 'AppData', 'Local', 'Temp', 'orchtopus-spike-m2open'), 'C:\\work\\scratch');
  rep(`${homeFwd}/AppData/Local/Temp/orchtopus-spike-m2open`, 'C:/work/scratch');
  rep(bs2(spikeRootWin), 'C:\\\\work');
  rep(spikeRootWin, 'C:\\work');
  rep(spikeRootFwd, 'C:/work');
  rep(repoWin.replace(/[\\/:]/g, '-'), 'C--work-acme-app');
  rep(repoWin.replace(/[\\/:.]/g, '-'), 'C--work-acme-app');
  // Home folder and user name.
  rep(bs2(HOME), 'C:\\\\Users\\\\demo');
  rep(HOME, 'C:\\Users\\demo');
  rep(homeFwd, 'C:/Users/demo');
  rep(
    homeFwd.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`),
    '/c/Users/demo',
  );
  rep(user, 'demo');
  rep(hostname(), 'DEMO-PC');
  // Per-user hash of the Claude temp folder.
  t = t.replace(
    /([\\/]+)claude([\\/]+)[0-9a-f]{16}([\\/]+)/gi,
    (_m, a, b, c) => `${a}claude${b}0123456789abcdef${c}`,
  );
  // Background task ids.
  backgroundIds.forEach((id, i) => rep(id, `bdemo${String(i + 1).padStart(4, '0')}`));
  // Ids, in order of first appearance.
  const uuids = new Map();
  t = t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) => {
    const k = m.toLowerCase();
    if (!uuids.has(k))
      uuids.set(
        k,
        `${String(uuids.size + 1).repeat(8)}-${String(uuids.size + 1).repeat(4)}-4${String(uuids.size + 1).repeat(3)}-8${String(uuids.size + 1).repeat(3)}-${String(uuids.size + 1).repeat(12)}`,
      );
    return uuids.get(k);
  });
  const toolus = new Map();
  t = t.replace(/toolu_[A-Za-z0-9]+/g, (m) => {
    if (!toolus.has(m)) toolus.set(m, `toolu_01DEMO${String(toolus.size + 1).padStart(14, '0')}`);
    return toolus.get(m);
  });
  return t;
}

export async function buildFixtures({ inventory, sessionDir, FIXTURES, ids }) {
  rmSync(FIXTURES, { recursive: true, force: true });
  mkdirSync(FIXTURES, { recursive: true });
  const files = [];
  const missing = [];
  const rows = Object.fromEntries(ids.map((id) => [id, inventory(id)]));
  for (const [hook, caseName, session, event, tool, nth, filter] of PICKS) {
    const matches = (rows[session] ?? [])
      .filter((r) => r.event === event && (tool === '' ? true : r.tool === tool))
      .filter((r) => {
        if (!filter) return true;
        const j = JSON.parse(
          readFileSync(join(sessionDir(session), 'raw', r.file), 'utf8').replace(/^\uFEFF/, ''),
        );
        return filter(j);
      });
    const row = matches[nth - 1];
    if (!row) {
      missing.push(`${hook}.${caseName}`);
      continue;
    }
    const buf = readFileSync(join(sessionDir(session), 'raw', row.file));
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    const backgroundIds = (parsed.background_tasks ?? []).map((b) => b.id).filter(Boolean);
    const clean = sanitize(text, { backgroundIds });
    const base = `${hook}.${caseName}`;
    // Recorded bytes (BOM and CRLF as sent: neither was present).
    writeFileSync(join(FIXTURES, `${base}.json`), clean);
    files.push({
      file: `${base}.json`,
      hook,
      case: caseName,
      origin: 'recorded',
      bom: row.bom,
      crlf: row.crlf,
    });
    writeFileSync(
      join(FIXTURES, `${base}.bom.json`),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(clean, 'utf8')]),
    );
    files.push({ file: `${base}.bom.json`, hook, case: caseName, origin: 'synthetic-variant' });
    writeFileSync(
      join(FIXTURES, `${base}.crlf.json`),
      `${JSON.stringify(JSON.parse(clean), null, 2).replaceAll('\n', '\r\n')}\r\n`,
    );
    files.push({ file: `${base}.crlf.json`, hook, case: caseName, origin: 'synthetic-variant' });
  }
  const index = {
    cliVersion: '2.1.332',
    recordedAt: new Date().toISOString().slice(0, 10),
    files: files.map(({ file, hook, case: c, origin }) => ({ file, hook, case: c, origin })),
  };
  writeFileSync(join(FIXTURES, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  const anyBom = files.some((f) => f.bom);
  const anyCrlf = files.some((f) => f.crlf);
  console.log(
    `fixtures: ${files.filter((f) => f.origin === 'recorded').length} recorded, ${files.length} files; BOM in recorded stdin: ${anyBom}; CRLF: ${anyCrlf}; missing: ${missing.join(', ') || 'none'}; exists: ${existsSync(FIXTURES)}`,
  );
}
