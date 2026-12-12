// The fallback C notice of each session (spec 2.4), kept in `sessions\<id>\mods-notice.json`, so
// a session that keeps running across an app restart still shows its chip and banner. Reads are
// lazy and cached; writes run one after another per session, so the last notice set wins.
import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SessionView } from '../../shared/api-types';
import { sessionFiles, type DataPaths } from '../data-folder';
import { writeFileAtomic } from '../fs-atomic';

export type ModsNotice = SessionView['modsNotice'];

export interface ModsNoticeStore {
  get(sessionId: string): ModsNotice;
  /** Keeps the notice and writes it (null deletes the file). Never throws. */
  set(sessionId: string, notice: ModsNotice): void;
  /** Resolves once every started write has finished. */
  flush(): Promise<void>;
}

function parseNotice(text: string): ModsNotice | undefined {
  const value = JSON.parse(text) as { v?: unknown; notice?: unknown };
  const notice = value.notice as Record<string, unknown> | null | undefined;
  if (value.v !== 1) return undefined;
  if (notice === null) return null;
  if (
    typeof notice !== 'object' ||
    typeof notice['chip'] !== 'string' ||
    typeof notice['text'] !== 'string' ||
    (notice['severity'] !== 'info' && notice['severity'] !== 'red')
  ) {
    return undefined;
  }
  return { chip: notice['chip'], text: notice['text'], severity: notice['severity'] };
}

export function createModsNoticeStore(deps: {
  paths: DataPaths;
  log?: (message: string) => void;
  /** False once the session is removed: a late write then never recreates its folder. */
  exists?: (sessionId: string) => boolean;
}): ModsNoticeStore {
  const notices = new Map<string, ModsNotice>();
  const writes = new Map<string, Promise<void>>();

  const load = (sessionId: string): ModsNotice => {
    let notice: ModsNotice = null;
    try {
      const parsed = parseNotice(
        readFileSync(sessionFiles(deps.paths, sessionId).modsNotice, 'utf8'),
      );
      if (parsed === undefined) deps.log?.(`The mods notice of session ${sessionId} is damaged.`);
      else notice = parsed;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') {
        deps.log?.(`Could not read the mods notice of session ${sessionId}.`);
      }
    }
    notices.set(sessionId, notice);
    return notice;
  };

  return {
    get: (sessionId) =>
      notices.has(sessionId) ? (notices.get(sessionId) ?? null) : load(sessionId),
    set: (sessionId, notice) => {
      const kept = notice === null ? null : { ...notice };
      notices.set(sessionId, kept);
      const file = sessionFiles(deps.paths, sessionId).modsNotice;
      const run = async (): Promise<void> => {
        if (kept === null) {
          await rm(file, { force: true });
          return;
        }
        if (deps.exists?.(sessionId) === false) return;
        await mkdir(dirname(file), { recursive: true });
        await writeFileAtomic(file, `${JSON.stringify({ v: 1, notice: kept }, null, 2)}\n`);
      };
      const next = (writes.get(sessionId) ?? Promise.resolve())
        .then(run)
        .catch((error: unknown) => {
          deps.log?.(
            `Could not save the mods notice of session ${sessionId}: ${error instanceof Error ? error.message : 'error'}`,
          );
        });
      writes.set(sessionId, next);
      void next.then(() => {
        if (writes.get(sessionId) === next) writes.delete(sessionId);
      });
    },
    flush: async () => {
      await Promise.all([...writes.values()]);
    },
  };
}
