// The run-time chain check (spec 2.4): each session's --debug-file is read for its chain lines
// only. A deciding mod seen ahead of the guard stops the session; from then on every start turns
// that mod off (fallback C). The ids are kept in `<state>\mods-ahead-of-guard.json`, so an app
// restart does not let the mod run first again. Lead decision (Task 20c): the check runs on the
// app's case tick; a session is stopped once per mod that was on in it.
import { readFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { SessionView } from '../../shared/api-types';
import { checkChain } from '../base-setup/chain-check';
import { debugLogFile, sessionFiles, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';
import type { Store } from '../store/event-log';
import { getSessionState, listSessions } from '../store/projections';

/** Read per session and check; a longer log is read on the next checks. */
const MAX_READ_BYTES = 1024 * 1024;

export interface ChainWatch {
  /** Reads what the debug logs gained since the last check and acts on it. Never throws. */
  check(): Promise<void>;
  /** Mods seen ahead of the guard in any session; every later start turns them off. */
  forcedOff(): ReadonlySet<string>;
}

export interface ChainWatchDeps {
  paths: DataPaths;
  store: Store;
  /** Stops a session (the session service's stop). */
  stop(sessionId: string): Promise<unknown>;
  setModsNotice(sessionId: string, notice: SessionView['modsNotice']): void;
  log(message: string): void;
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

function readForced(file: string): Set<string> {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { ids?: unknown };
    return new Set(
      Array.isArray(value.ids)
        ? value.ids.filter((id): id is string => typeof id === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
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
    cursor.rest = cut < 0 ? text : text.slice(cut + 1);
    return cut < 0 ? null : text.slice(0, cut + 1);
  } finally {
    await handle.close();
  }
}

export function createChainWatch(deps: ChainWatchDeps): ChainWatch {
  const forced = readForced(deps.paths.modsAheadFile);
  const cursors = new Map<string, Cursor>();
  let running: Promise<void> | null = null;

  const remember = async (ids: readonly string[]): Promise<void> => {
    const before = forced.size;
    for (const id of ids) forced.add(id);
    if (forced.size === before) return;
    await writeFileAtomic(
      deps.paths.modsAheadFile,
      `${JSON.stringify({ v: 1, ids: [...forced] }, null, 2)}\n`,
    );
  };

  const checkSession = async (sessionId: string): Promise<void> => {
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
    await remember(ahead);
    deps.setModsNotice(sessionId, aheadNotice(ahead));
    deps.log(`A mod ran ahead of the guard in session ${sessionId}; the session is stopped.`);
    await deps.stop(sessionId);
  };

  const runCheck = async (): Promise<void> => {
    for (const row of listSessions(deps.store.db)) {
      const word = getSessionState(deps.store.db, row.id)?.word;
      if (word === 'stopped' || word === 'failed') continue;
      try {
        await checkSession(row.id);
      } catch (error) {
        deps.log(
          `Chain check of session ${row.id} failed: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
  };

  return {
    check: () => {
      // One check at a time; a tick during a check waits for it instead of reading twice.
      running ??= runCheck().finally(() => {
        running = null;
      });
      return running;
    },
    forcedOff: () => forced,
  };
}
