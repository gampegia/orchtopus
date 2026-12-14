// Fallback C (spec 2.4): before every start and resume the app finds the user's mods that decide
// on tool calls, and turns off (`enabledPlugins: false`) each one that is not proven to load
// after the guard. Pure apart from the injected readers: the caller runs `claude plugin list
// --json` and `claude plugin validate <installPath> --json` through the spawn registry.
//
// Recorded shapes (fixtures/, Claude Code 2.1.332): the plugin list is an array of
// `{ id, scope, enabled, installPath? }`; built-ins (`cc-*@builtin`) have no install path.
// `validate --json` lists each hooks module under `contents[].modules[].hooks[]` with its
// `pattern` (and `isGate`, which alone never makes a mod deciding, EV-I3).
import { join } from 'node:path';
import type { SessionView } from '../../shared/api-types';

/** Hook patterns that can decide on a tool call (spec 2.4). */
export const DECIDING_PATTERNS = [
  'tool.call',
  'tool.check',
  'tool.judge',
  'tool.run',
  'classic.PreToolUse',
  'classic.PermissionRequest',
  'plugin.register',
] as const;

/** A deciding mod the guard admits: its id and the deciding patterns it registered with. */
export interface AllowedMod {
  id: string;
  patterns: string[];
}

export interface DecidingMod {
  /** `<plugin>@<marketplace>`, or `@synced`, `@inline`, `@skills-dir` (T1). */
  id: string;
  /** The plugin list's `scope`: `user`, `project`, `synced` and so on. */
  scope: string;
  /** Its deciding patterns; empty when `validate` could not be read. */
  patterns: string[];
  /** True when the patterns are not known (validate failed, or no install path to validate). */
  unknown: boolean;
}

export type LoginType = 'team-enterprise' | 'other' | 'unknown';

export interface FallbackInput {
  deciding: readonly DecidingMod[];
  /** A managed settings file or `managed-settings.d` folder exists. */
  managedSettings: boolean;
  /** A `managed-mcp.json` exists. */
  managedMcp: boolean;
  login: LoginType;
}

export interface FallbackPlan {
  disabled: DecidingMod[];
  wholeSession: boolean;
  allowed: AllowedMod[];
  notice: SessionView['modsNotice'];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch {
    return undefined;
  }
}

function modulePatterns(modules: unknown, out: string[]): boolean {
  if (modules === undefined) return true;
  if (!Array.isArray(modules)) return false;
  for (const module of modules) {
    if (!isObject(module)) return false;
    const hooks = module['hooks'];
    if (hooks === undefined) continue;
    if (!Array.isArray(hooks)) return false;
    for (const hook of hooks) {
      const pattern = isObject(hook) ? hook['pattern'] : undefined;
      if (typeof pattern !== 'string') return false;
      out.push(pattern);
    }
  }
  return true;
}

/**
 * The deciding patterns of one `validate --json` output, each once, in order of appearance;
 * null when the output is not a successful validate result.
 */
export function decidingPatterns(value: unknown): string[] | null {
  if (!isObject(value) || value['success'] !== true) return null;
  const contents = value['contents'];
  if (!Array.isArray(contents)) return null;
  const all: string[] = [];
  const manifest = value['manifest'];
  if (isObject(manifest) && !modulePatterns(manifest['modules'], all)) return null;
  for (const item of contents) {
    if (!isObject(item) || !modulePatterns(item['modules'], all)) return null;
  }
  const deciding = all.filter((p) => (DECIDING_PATTERNS as readonly string[]).includes(p));
  return [...new Set(deciding)];
}

interface ListedMod {
  id: string;
  scope: string;
  enabled: boolean;
  installPath: string | null;
}

function parsePluginList(text: string): ListedMod[] {
  const value = parseJson(text);
  if (!Array.isArray(value)) throw new Error('the plugin list could not be read');
  return value.map((entry) => {
    if (!isObject(entry) || typeof entry['id'] !== 'string') {
      throw new Error('the plugin list could not be read');
    }
    const path = entry['installPath'];
    return {
      id: entry['id'],
      scope: typeof entry['scope'] === 'string' ? entry['scope'] : '',
      // Only an explicit false is off; a missing or odd value is checked like an enabled mod.
      enabled: entry['enabled'] !== false,
      installPath: typeof path === 'string' && path !== '' ? path : null,
    };
  });
}

export interface DetectInput {
  /**
   * Stdout of `claude plugin list --json`. Run it with cwd = the session's worktree, so the
   * project-scope mods of that repository are listed too.
   */
  listPlugins: () => Promise<string>;
  /** Stdout of `claude plugin validate <installPath> --json`. */
  validate: (installPath: string) => Promise<string>;
}

/**
 * Claude Code's own built-ins: an id ending in `@builtin`, or a bare `cc-plugin-*` id with no
 * `@` (as in the T1 chain lines). `cc-plugin-x@acme-market` is a user mod.
 */
export function isBuiltInModId(id: string): boolean {
  return id.endsWith('@builtin') || (id.startsWith('cc-plugin-') && !id.includes('@'));
}

/**
 * The enabled mods that decide on tool calls. Only built-ins are skipped without a check. A mod
 * whose validate fails or cannot be read, or one without an install path to validate, counts as
 * deciding with unknown patterns, so it is never silently trusted. An unreadable list throws.
 */
export async function detectDecidingMods(input: DetectInput): Promise<DecidingMod[]> {
  const listed = parsePluginList(await input.listPlugins());
  // The validates run side by side (the caller bounds how many); results keep the list order.
  const checked = await Promise.all(
    listed.map(async (mod): Promise<DecidingMod | null> => {
      if (!mod.enabled) return null;
      let patterns: string[] | null = null;
      if (mod.installPath === null) {
        if (isBuiltInModId(mod.id)) return null;
      } else {
        try {
          patterns = decidingPatterns(parseJson(await input.validate(mod.installPath)));
        } catch {
          patterns = null;
        }
      }
      if (patterns === null) return { id: mod.id, scope: mod.scope, patterns: [], unknown: true };
      return patterns.length > 0
        ? { id: mod.id, scope: mod.scope, patterns, unknown: false }
        : null;
    }),
  );
  return checked.filter((mod): mod is DecidingMod => mod !== null);
}

/** Plugin id suffixes that are not a marketplace (T1). */
const NOT_A_MARKETPLACE = new Set(['inline', 'skills-dir', 'synced', 'builtin']);

/**
 * Proven to load after the guard: a mod installed at user scope from a marketplace (T1).
 * Every other source (`@synced`, project scope and anything not tested) is not.
 */
function loadsAfterGuard(mod: DecidingMod): boolean {
  // Unknown patterns cannot be put on the guard's list, so such a mod is off wherever it is from.
  if (mod.unknown) return false;
  const at = mod.id.lastIndexOf('@');
  if (at <= 0) return false;
  const marketplace = mod.id.slice(at + 1);
  return mod.scope === 'user' && marketplace !== '' && !NOT_A_MARKETPLACE.has(marketplace);
}

/** Spec 2.4, the red banner for an organisation-managed machine or login. */
export const ORGANISATION_NOTICE =
  'An organisation mod decides on commands ahead of Orchtopus. Holds may be skipped.';

function chip(count: number): string {
  return count === 1 ? '1 mod off' : `${String(count)} mods off`;
}

function names(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join('');
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1] ?? ''}`;
}

/** Spec 2.4, the reason behind the chip, for one mod or several. */
function offText(mods: readonly DecidingMod[]): string {
  const one = mods.length === 1;
  return (
    `${names(mods.map((m) => m.id))} ${one ? 'decides' : 'decide'} on commands and Orchtopus ` +
    `cannot prove its guard runs first, so ${one ? 'it is' : 'they are'} off in this session. ` +
    'Your other mods run.'
  );
}

export function planFallbackC(input: FallbackInput): FallbackPlan {
  const wholeSession =
    input.managedSettings || input.managedMcp || input.login === 'team-enterprise';
  if (wholeSession) {
    // Managed policy can refuse the guard and run the built-in guard first (EV-I3): fallback C
    // for every deciding mod. A force-enabled organisation mod stays on; the red notice says so.
    const disabled = [...input.deciding];
    return {
      disabled,
      wholeSession: true,
      allowed: [],
      notice: {
        chip: disabled.length > 0 ? chip(disabled.length) : 'Organisation mods',
        text: ORGANISATION_NOTICE,
        severity: 'red',
      },
    };
  }
  const disabled = input.deciding.filter((mod) => !loadsAfterGuard(mod));
  const allowed = input.deciding
    .filter(loadsAfterGuard)
    .map((mod) => ({ id: mod.id, patterns: [...mod.patterns] }));
  return { disabled, wholeSession: false, allowed, notice: infoNotice(disabled, input.login) };
}

/** Spec 2.4 has no text for it; lead decision (fix round 1, S5). */
export const LOGIN_UNKNOWN_NOTICE =
  'Orchtopus could not read the login type; an organisation mod may run ahead of Orchtopus.';

function infoNotice(disabled: readonly DecidingMod[], login: LoginType): FallbackPlan['notice'] {
  const unknownLogin = login === 'unknown';
  if (disabled.length === 0) {
    return unknownLogin
      ? { chip: 'mods: login unknown', text: LOGIN_UNKNOWN_NOTICE, severity: 'info' }
      : null;
  }
  const text = offText(disabled);
  return {
    chip: chip(disabled.length),
    text: unknownLogin ? `${text} ${LOGIN_UNKNOWN_NOTICE}` : text,
    severity: 'info',
  };
}

/**
 * The login type from `claude auth status --json`: Team or Enterprise when `subscriptionType`
 * or `planTier`, lower-cased, contains `team` or `enterprise` (lead decision); `unknown` when a
 * field is missing or the call failed (`null`), so it never makes a session whole-session.
 */
export function parseLoginType(raw: string | null): LoginType {
  if (raw === null) return 'unknown';
  const value = parseJson(raw);
  if (!isObject(value)) return 'unknown';
  const fields = [value['subscriptionType'], value['planTier']];
  const texts = fields.filter((f): f is string => typeof f === 'string');
  if (texts.some((t) => /team|enterprise/.test(t.toLowerCase()))) return 'team-enterprise';
  return texts.length === fields.length ? 'other' : 'unknown';
}

/**
 * The Windows managed policy files (https://code.claude.com/docs/en/managed-settings, "Where
 * each mechanism stores the policy", read 2026-12-01): `managed-settings.json`, the
 * `managed-settings.d` folder and `managed-mcp.json` in `C:\Program Files\ClaudeCode\`. The
 * legacy `C:\ProgramData\ClaudeCode\` path is not read by Claude Code. Registry policies
 * (HKLM and HKCU `SOFTWARE\Policies\ClaudeCode`) and server-managed settings are not files.
 */
export function managedPolicyFiles(programFiles: string): { settings: string[]; mcp: string[] } {
  const dir = join(programFiles, 'ClaudeCode');
  return {
    settings: [join(dir, 'managed-settings.json'), join(dir, 'managed-settings.d')],
    mcp: [join(dir, 'managed-mcp.json')],
  };
}

/** Which managed policy files exist; a check that fails counts as present. */
export async function readManagedPolicy(
  exists: (path: string) => Promise<boolean>,
  programFiles: string,
): Promise<{ managedSettings: boolean; managedMcp: boolean }> {
  const any = async (paths: string[]): Promise<boolean> => {
    for (const path of paths) {
      try {
        if (await exists(path)) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  const files = managedPolicyFiles(programFiles);
  return { managedSettings: await any(files.settings), managedMcp: await any(files.mcp) };
}
