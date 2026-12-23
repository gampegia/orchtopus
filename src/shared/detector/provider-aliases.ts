// Stored `gh` and `glab` aliases (M3 wave 1, spec C1 as amended): an unknown `gh` or `glab`
// sub-command may be an alias the user stored, so the detector reads the alias file read-only,
// at the locations the official docs and the installed `gh` name (docs/evidence EV-I26), with no
// `gh alias list` spawn, so the helper and the app read the same text. A file that exists but
// cannot be read or parsed is `unreadable`: the unknown sub-command then holds, never passes.
import { readFile, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { LinkFs } from './links';
import { isNetworkOrLinked, isNetworkPath } from './paths';
import type { NormalCall } from './types';

export type AliasProgram = 'gh' | 'glab';

/** The file calls the alias reader makes; Node's `fs/promises` fits. */
export interface AliasFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  stat(path: string): Promise<{ size: number }>;
  /** What the link walk of `isNetworkOrLinked` reads; the disk by default. */
  links?: LinkFs;
}

const nodeFs: AliasFs = { readFile: (path, encoding) => readFile(path, encoding), stat };

/** The largest alias file read: a larger one is `unreadable` (fix round 1, security N5). */
export const ALIAS_FILE_CAP = 1024 * 1024;

/** The time for one alias read, as for one git read (`src/main/git/detector-git.ts`). */
export const ALIAS_READ_TIMEOUT_MS = 1500;

export type AliasEnv = Readonly<Record<string, string | undefined>>;

/** gh's own top-level commands (gh 2.102.0 `gh help`): an alias cannot shadow one. */
const GH_COMMANDS = new Set(
  (
    'agent-task alias api attestation auth browse cache codespace completion config copilot ' +
    'discussion extension gist gpg-key help issue label licenses org pr preview project release ' +
    'repo ruleset run search secret skill ssh-key status variable version workflow cs ext ' +
    'extensions at rs'
  ).split(' '),
);

/** glab's own top-level commands (docs.gitlab.com/cli/commands/) and their usual aliases. */
const GLAB_COMMANDS = new Set(
  (
    'alias analytics api artifact-central attestation auth changelog check-update ci cluster ' +
    'completion config container-registry dependency-firewall deploy-key deploy-token duo ' +
    'gpg-key incident issue iteration job label milestone minder mr opentofu orbit packages ' +
    'release repo runner runner-controller schedule search securefile security ' +
    'service-account skills snippet ssh-key stack timelog todo token user variable version ' +
    'whatsnew work-items help mcp pipe pipeline project update upgrade'
  ).split(' '),
);

/** gh and glab options that take a separate value. */
const VALUE_FLAGS = new Set(['-r', '--repo', '--hostname']);

/** The environment value of `name` (case-insensitive on Windows); empty counts as unset. */
function envValue(env: AliasEnv, name: string, windows: boolean): string | null {
  const exact = env[name];
  if (exact !== undefined) return exact === '' ? null : exact;
  if (!windows) return null;
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  const value = key === undefined ? undefined : env[key];
  return value === undefined || value === '' ? null : value;
}

interface GlabDirs {
  /** `GLAB_CONFIG_DIR`, when set: the only folder. */
  override: string | null;
  legacy: string | null;
  home: string | null;
  systems: string[];
}

function glabDirs(env: AliasEnv, platform: NodeJS.Platform): GlabDirs {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const get = (name: string): string | null => envValue(env, name, windows);
  const override = get('GLAB_CONFIG_DIR');
  const userHome = windows ? get('USERPROFILE') : get('HOME');
  const legacy = userHome === null ? null : path.join(userHome, '.config', 'glab-cli');
  // github.com/adrg/xdg: XDG_CONFIG_HOME, else the platform default; XDG_CONFIG_DIRS likewise.
  let configHome = get('XDG_CONFIG_HOME');
  if (configHome === null) {
    if (windows) configHome = get('LOCALAPPDATA');
    else if (userHome !== null) {
      configHome =
        platform === 'darwin'
          ? path.join(userHome, 'Library', 'Application Support')
          : path.join(userHome, '.config');
    }
  }
  const dirsVar = get('XDG_CONFIG_DIRS');
  let systems: string[];
  if (dirsVar !== null) systems = dirsVar.split(windows ? ';' : ':').filter((d) => d !== '');
  else if (windows) systems = [get('ProgramData'), get('APPDATA')].filter((d) => d !== null);
  else if (platform === 'darwin') systems = ['/Library/Application Support'];
  else systems = ['/etc/xdg'];
  return {
    override,
    legacy,
    home: configHome === null ? null : path.join(configHome, 'glab-cli'),
    systems: systems.map((d) => path.join(d, 'glab-cli')),
  };
}

/** gh's one config folder: the first set of GH_CONFIG_DIR, XDG_CONFIG_HOME, AppData, HOME. */
function ghDir(env: AliasEnv, platform: NodeJS.Platform): string | null {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const get = (name: string): string | null => envValue(env, name, windows);
  const own = get('GH_CONFIG_DIR');
  if (own !== null) return own;
  const xdg = get('XDG_CONFIG_HOME');
  if (xdg !== null) return path.join(xdg, 'gh');
  const appData = windows ? get('AppData') : null;
  if (appData !== null) return path.join(appData, 'GitHub CLI');
  const home = windows ? get('USERPROFILE') : get('HOME');
  return home === null ? null : path.join(home, '.config', 'gh');
}

/**
 * The alias files of `program`, in precedence order (EV-I26). `gh`: the one `config.yml` (its
 * `aliases:` map). `glab`: `aliases.yml` in `GLAB_CONFIG_DIR` alone, or else in the legacy
 * `~/.config/glab-cli`, the XDG config home and the XDG config folders.
 */
export function aliasFileLocations(
  program: AliasProgram,
  env: AliasEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const path = platform === 'win32' ? win32 : posix;
  if (program === 'gh') {
    const dir = ghDir(env, platform);
    return dir === null ? [] : [path.join(dir, 'config.yml')];
  }
  const dirs = glabDirs(env, platform);
  if (dirs.override !== null) return [path.join(dirs.override, 'aliases.yml')];
  const all = [dirs.legacy, dirs.home, ...dirs.systems].filter((d) => d !== null);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of all) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.join(dir, 'aliases.yml'));
  }
  return out;
}

/**
 * The one alias file glab reads: `aliases.yml` beside the `config.yml` it loads, which is the
 * first that exists of the legacy folder, the XDG config home and the XDG config folders, or
 * else the XDG config home (gitlab.com/gitlab-org/cli `internal/config/config_file.go`).
 */
async function glabAliasFile(
  env: AliasEnv,
  fs: AliasFs,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const path = platform === 'win32' ? win32 : posix;
  const dirs = glabDirs(env, platform);
  if (dirs.override !== null) return path.join(dirs.override, 'aliases.yml');
  for (const dir of [dirs.legacy, dirs.home, ...dirs.systems]) {
    if (dir === null) continue;
    try {
      await fs.stat(onThisMachine(path.join(dir, 'config.yml'), fs, platform));
      return path.join(dir, 'aliases.yml');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return dirs.home === null ? null : path.join(dirs.home, 'aliases.yml');
}

/**
 * The network guard of the alias read (M2 spec 5.3 "Network paths"; fix round 2, code N3): the
 * detector's one predicate, so a folder or file behind a link to a share is not read either (D2).
 * Its link walk knows drive paths only, so another platform checks the written path. Not
 * `guardNetwork`'s file system: that reports a network file as missing, which here would mean
 * "no aliases", a pass. The error has no code, so the aliases are `unreadable` and the call holds.
 */
function onThisMachine(path: string, fs: AliasFs, platform: NodeJS.Platform): string {
  const remote = platform === 'win32' ? isNetworkOrLinked(path, fs.links) : isNetworkPath(path);
  if (remote) throw new Error('an alias file on a network path is not read');
  return path;
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function readAliases(
  program: AliasProgram,
  env: AliasEnv,
  fs: AliasFs,
  platform: NodeJS.Platform,
): Promise<Record<string, string> | 'unreadable'> {
  const file =
    program === 'gh'
      ? (aliasFileLocations('gh', env, platform)[0] ?? null)
      : await glabAliasFile(env, fs, platform);
  if (file === null) return {};
  let text: string;
  try {
    if ((await fs.stat(onThisMachine(file, fs, platform))).size > ALIAS_FILE_CAP)
      return 'unreadable';
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    return isMissing(error) ? {} : 'unreadable';
  }
  if (text.length > ALIAS_FILE_CAP) return 'unreadable';
  return program === 'gh' ? parseGhAliases(text) : parseYamlMap(text.split(/\r?\n/), 0);
}

/**
 * The stored aliases of `program`: `{}` when no alias file exists, `unreadable` when one exists
 * but cannot be read or parsed, sits on a network path, or takes longer than
 * `ALIAS_READ_TIMEOUT_MS`. Alias names are lower case.
 */
export async function readProviderAliases(
  program: AliasProgram,
  env: AliasEnv,
  fs: AliasFs = nodeFs,
  platform: NodeJS.Platform = process.platform,
): Promise<Record<string, string> | 'unreadable'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'unreadable'>((done) => {
    timer = setTimeout(() => {
      done('unreadable');
    }, ALIAS_READ_TIMEOUT_MS);
  });
  try {
    const read = readAliases(program, env, fs, platform).catch(() => 'unreadable' as const);
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One plain, single- or double-quoted YAML scalar and the rest of the line; null when not. */
function scalar(text: string): { value: string; rest: string } | null {
  if (text.startsWith("'")) {
    let value = '';
    for (let i = 1; i < text.length; i++) {
      const ch = text.charAt(i);
      if (ch !== "'") value += ch;
      else if (text.charAt(i + 1) === "'") {
        value += "'";
        i++;
      } else return { value, rest: text.slice(i + 1) };
    }
    return null;
  }
  if (text.startsWith('"')) {
    const escapes: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', n: '\n', t: '\t' };
    let value = '';
    for (let i = 1; i < text.length; i++) {
      const ch = text.charAt(i);
      if (ch === '"') return { value, rest: text.slice(i + 1) };
      if (ch !== '\\') {
        value += ch;
        continue;
      }
      const next = text.charAt(++i);
      const known = escapes[next];
      if (known !== undefined) value += known;
      else if (next === 'u' && /^[0-9a-f]{4}$/i.test(text.slice(i + 1, i + 5))) {
        value += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16));
        i += 4;
      } else return null;
    }
    return null;
  }
  // Indicators that start a tag, an anchor, a flow collection or a block scalar.
  if (/^[!&*[\]{}|>@`%,]/.test(text)) return null;
  const comment = text.search(/\s#/);
  const value = (comment === -1 ? text : text.slice(0, comment)).trimEnd();
  return { value, rest: '' };
}

/** The rest of a line after a scalar must be blank or a comment. */
function blankRest(rest: string): boolean {
  return /^\s*(#.*)?$/.test(rest);
}

/**
 * A YAML block map of `key: value` lines at one indentation; `unreadable` for anything else
 * (nested maps, lists, multi-line or block scalars, tags, anchors).
 */
function parseYamlMap(
  lines: readonly string[],
  indent: number,
): Record<string, string> | 'unreadable' {
  const out: Record<string, string> = {};
  for (const raw of lines) {
    const line = raw.replace(/^\uFEFF/, '');
    if (/^\s*(#.*)?$/.test(line) || line === '---' || line === '...') continue;
    const own = line.length - line.trimStart().length;
    if (own !== indent || /^\s*-(\s|$)/.test(line)) return 'unreadable';
    const body = line.slice(indent);
    let name: string;
    let after: string;
    if (body.startsWith("'") || body.startsWith('"')) {
      const quoted = scalar(body);
      if (quoted === null || !/^:(\s|$)/.test(quoted.rest)) return 'unreadable';
      name = quoted.value;
      after = quoted.rest.slice(1);
    } else {
      const sep = body.search(/:(\s|$)/);
      if (sep <= 0) return 'unreadable';
      const plain = scalar(body.slice(0, sep));
      if (plain === null) return 'unreadable';
      name = plain.value;
      after = body.slice(sep + 1);
    }
    if (name === '') return 'unreadable';
    const valueText = after.trimStart();
    if (valueText === '' || valueText.startsWith('#')) {
      out[name.toLowerCase()] = '';
      continue;
    }
    const value = scalar(valueText);
    if (value === null || !blankRest(value.rest)) return 'unreadable';
    out[name.toLowerCase()] = value.value;
  }
  return out;
}

/** The `aliases:` map of gh's config.yml; `{}` when the file has none. */
export function parseGhAliases(text: string): Record<string, string> | 'unreadable' {
  const lines = text.split(/\r?\n/).map((l, i) => (i === 0 ? l.replace(/^\uFEFF/, '') : l));
  const starts = lines.flatMap((l, i) => (/^["']?aliases["']?\s*:/.test(l) ? [i] : []));
  if (starts.length === 0) return {};
  if (starts.length > 1) return 'unreadable';
  const at = starts[0] ?? 0;
  const head = (lines[at] ?? '').replace(/^["']?aliases["']?\s*:/, '').trim();
  if (head === '{}' || head.startsWith('{}#') || /^\{\}\s+#/.test(head)) return {};
  if (head !== '' && !head.startsWith('#')) return 'unreadable';
  const block: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line) && !line.startsWith('#')) break;
    block.push(line);
  }
  const first = block.find((l) => !/^\s*(#.*)?$/.test(l));
  if (first === undefined) return {};
  return parseYamlMap(block, first.length - first.trimStart().length);
}

/** The sub-command of a gh or glab call that may be a stored alias; null when it cannot be one. */
export function aliasCandidate(call: NormalCall): { index: number; name: string } | null {
  const program = call.program;
  if (program !== 'gh' && program !== 'glab') return null;
  for (let i = 0; i < call.args.length; i++) {
    const arg = call.args[i] ?? '';
    if (call.wild[i] != null) return null;
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg.toLowerCase())) i++;
      continue;
    }
    const name = arg.toLowerCase();
    const own = program === 'gh' ? GH_COMMANDS : GLAB_COMMANDS;
    // An alias name is one word.
    if (own.has(name) || !/^[^\s/\\'"$`=]+$/.test(name)) return null;
    return { index: i, name };
  }
  return null;
}
