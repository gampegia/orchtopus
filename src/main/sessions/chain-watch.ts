// The run-time chain check (spec 2.4): each session's --debug-file is read for its chain lines
// only. A deciding mod seen ahead of the guard stops the session; from then on every start turns
// that mod off (fallback C). The ids are kept in `<state>\mods-ahead-of-guard.json`, so an app
// restart does not let the mod run first again. Lead decision (Task 20c): the check runs on the
// app's case tick.
//
// A hit is kept until the session is stopped: a stop that is refused (the start is still running)
// or fails is tried again on every check, and a file that cannot be written is written again.
// Known limit: spec 2.4 names no way to take an id off the list again.
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { SessionStateWord, SessionView } from '../../shared/api-types';
import { checkChain } from '../base-setup/chain-check';
import { debugLogFile, sessionFiles, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';

/** Read per session and check; a longer log is read on the next checks. */
const MAX_READ_BYTES = 1024 * 1024;
/**
 * The longest unfinished line kept between reads. A chain line is short, and the pattern is
 * anchored at the line start, so a longer one is never a chain line and is dropped.
 */
export const MAX_LINE_REST = 64 * 1024;

export interface ChainWatch {
  /** Reads what the debug logs gained since the last check and acts on it. Never throws. */
  check(): Promise<void>;
  /** Mods seen ahead of the guard in any session; every later start turns them off. */
  forcedOff(): ReadonlySet<string>;
  /**
   * True while the saved list cannot be trusted (unreadable, or damaged and kept as
   * `<file>.bad`): which mods ran ahead is unknown, so every start turns every deciding mod off.
   */
  damaged(): boolean;
  /** The session's process was replaced (a resume): its log is read from the start again. */
  reset(sessionId: string): void;
  /** Resolves when no check is running (app close). */
  idle(): Promise<void>;
}

export interface ChainWatchDeps {
  paths: DataPaths;
  /** Every stored session with its state word. */
  sessions(): { id: string; word: SessionStateWord | null }[];
  /** Stops a session (the session service's stop); a refusal or failure is tried again. */
  stop(sessionId: string): Promise<unknown>;
  setModsNotice(sessionId: string, notice: SessionView['modsNotice']): void;
  log(message: string): void;
  /** Replaces writeFileAtomic (tests). */
  write?: (file: string, text: string) => Promise<void>;
}

interface Cursor {
  offset: number;
  /** The start of a line that was not complete yet. */
  rest: string;
}

function names(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join('');
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1] ?? ''}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'error';
}

/** The notice of a stopped session; spec 2.4 has no text for it (lead decision, Task 20c). */
export function aheadNotice(ids: readonly string[]): NonNullable<SessionView['modsNotice']> {
  const one = ids.length === 1;
  return {
    chip: 'Stopped: mod ahead',
    text:
      `${names(ids)} ran ahead of the Orchtopus guard, so this session was stopped. ` +
      `The next start turns ${one ? 'it' : 'them'} off.`,
    severity: 'red',
  };
}

/** The plugin ids a session's settings turn off (`enabledPlugins: { id: false }`). */
function disabledIn(paths: DataPaths, sessionId: string): Set<string> {
  try {
    const settings = JSON.parse(readFileSync(sessionFiles(paths, sessionId).settings, 'utf8')) as {
      enabledPlugins?: Record<string, unknown>;
    };
    return new Set(
      Object.entries(settings.enabledPlugins ?? {})
        .filter(([, on]) => on === false)
        .map(([id]) => id),
    );
  } catch {
    return new Set();
  }
}

async function readNew(file: string, cursor: Cursor): Promise<string | null> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return null;
  }
  // A shorter file was replaced (a resumed session after a remove of the old one).
  if (size < cursor.offset) {
    cursor.offset = 0;
    cursor.rest = '';
  }
  if (size === cursor.offset) return null;
  const length = Math.min(size - cursor.offset, MAX_READ_BYTES);
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, cursor.offset);
    cursor.offset += bytesRead;
    const text = cursor.rest + buffer.subarray(0, bytesRead).toString('utf8');
    const cut = text.lastIndexOf('\n');
    const rest = cut < 0 ? text : text.slice(cut + 1);
    cursor.rest = rest.length > MAX_LINE_REST ? '' : rest;
    return cut < 0 ? null : text.slice(0, cut + 1);
  } finally {
    await handle.close();
  }
}

export function createChainWatch(deps: ChainWatchDeps): ChainWatch {
  const file = deps.paths.modsAheadFile;
  const badFile = `${file}.bad`;
  const write = deps.write ?? ((target: string, text: string) => writeFileAtomic(target, text));
  // A read that failed for another reason than a missing file: the list is unknown this run.
  let unreadable = false;

  /** The saved ids; a damaged file is moved aside (never overwritten) and logged. */
  const load = (): Set<string> => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ENOENT') return new Set();
      unreadable = true;
      deps.log(
        `Could not read mods-ahead-of-guard.json (${errorText(error)}); every deciding mod stays off.`,
      );
      return new Set();
    }
    try {
      const value = JSON.parse(text) as { v?: unknown; ids?: unknown };
      if (
        value.v === 1 &&
        Array.isArray(value.ids) &&
        value.ids.every((id) => typeof id === 'string')
      ) {
        return new Set(value.ids);
      }
    } catch {
      // Damaged: handled below.
    }
    deps.log(
      'mods-ahead-of-guard.json is damaged; it is kept as mods-ahead-of-guard.json.bad and every deciding mod stays off.',
    );
    try {
      renameSync(file, badFile);
    } catch (error) {
      unreadable = true;
      deps.log(`Could not move the damaged mods-ahead-of-guard.json aside (${errorText(error)}).`);
    }
    return new Set();
  };

  const forced = load();
  let unsaved = false;
  const cursors = new Map<string, Cursor>();
  // Hits whose session is not stopped yet, and the sessions whose stop already failed once.
  const pending = new Map<string, Set<string>>();
  const stopFailed = new Set<string>();
  let running: Promise<void> | null = null;

  const save = async (): Promise<void> => {
    // A file that could not be read is never overwritten with a shorter list.
    if (!unsaved || unreadable) return;
    try {
      await write(file, `${JSON.stringify({ v: 1, ids: [...forced] }, null, 2)}\n`);
      unsaved = false;
    } catch (error) {
      deps.log(`Could not save mods-ahead-of-guard.json (${errorText(error)}); trying again.`);
    }
  };

  const readSession = async (sessionId: string): Promise<void> => {
    const cursor = cursors.get(sessionId) ?? { offset: 0, rest: '' };
    cursors.set(sessionId, cursor);
    const text = await readNew(debugLogFile(deps.paths, sessionId), cursor);
    if (text === null) return;
    const { aheadOfGuard } = checkChain(text);
    if (aheadOfGuard.length === 0) return;
    // A mod this session already runs without cannot be ahead of the guard in it any more.
    const off = disabledIn(deps.paths, sessionId);
    const ahead = aheadOfGuard.filter((id) => !off.has(id));
    if (ahead.length === 0) return;
    for (const id of ahead) {
      if (!forced.has(id)) {
        forced.add(id);
        unsaved = true;
      }
    }
    const hits = pending.get(sessionId) ?? new Set<string>();
    for (const id of ahead) hits.add(id);
    pending.set(sessionId, hits);
  };

  const stopped = (sessionId: string, hits: ReadonlySet<string>): void => {
    pending.delete(sessionId);
    stopFailed.delete(sessionId);
    deps.setModsNotice(sessionId, aheadNotice([...hits]));
  };

  const tryStop = async (sessionId: string, hits: ReadonlySet<string>): Promise<void> => {
    try {
      await deps.stop(sessionId);
      deps.log(`A mod ran ahead of the guard in session ${sessionId}; the session is stopped.`);
      stopped(sessionId, hits);
    } catch (error) {
      // Kept: the next check tries again (a running start answers 409 until it is done).
      if (!stopFailed.has(sessionId)) {
        stopFailed.add(sessionId);
        deps.log(
          `A mod ran ahead of the guard in session ${sessionId}; the stop failed (${errorText(error)}) and is tried again.`,
        );
      }
    }
  };

  const runCheck = async (): Promise<void> => {
    const sessions = deps.sessions();
    const known = new Set(sessions.map((s) => s.id));
    for (const id of [...cursors.keys()]) if (!known.has(id)) cursors.delete(id);
    for (const id of [...pending.keys()]) if (!known.has(id)) pending.delete(id);
    for (const session of sessions) {
      if (session.word === 'stopped' || session.word === 'failed') {
        const hits = pending.get(session.id);
        if (hits !== undefined) stopped(session.id, hits);
        continue;
      }
      try {
        await readSession(session.id);
      } catch (error) {
        deps.log(`Chain check of session ${session.id} failed: ${errorText(error)}`);
      }
    }
    // Each part on its own: a failed save never skips a stop, and the other way round.
    await save();
    await Promise.all([...pending].map(([id, hits]) => tryStop(id, hits)));
  };

  return {
    check: () => {
      // One check at a time; a tick during a check waits for it instead of reading twice.
      running ??= runCheck()
        .catch((error: unknown) => {
          deps.log(`Chain check failed: ${errorText(error)}`);
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
    forcedOff: () => forced,
    damaged: () => unreadable || existsSync(badFile),
    reset: (sessionId) => {
      cursors.delete(sessionId);
    },
    idle: () => running ?? Promise.resolve(),
  };
}
