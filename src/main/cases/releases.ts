// Releases (spec 1.4, 2.3): the user's "allow once" for a danger case. Every change is an event
// (`release.created`, `release.used`, `release.expired`); the projections hold the state and
// `findRelease` (spec 2.2 step 2) is the one lookup. Call these inside the caller's transaction.
import { randomUUID } from 'node:crypto';
import type { AskerVia, ReleaseExpiredPayload } from '../../shared/events';
import type { Store } from '../store/event-log';
import { findRelease, getRelease, type ReleaseRow } from '../store/projections';
import { RELEASE_TTL_S } from '../timings';

export interface ReleaseLookup {
  sessionId: string;
  inputHash: string;
  cwd: string;
  /** The asking call's `tool_use_id`; null when Claude Code gave none. */
  toolUseId: string | null;
}

export interface ReleaseTarget {
  caseId: string;
  sessionId: string;
  projectId: string | null;
  inputHash: string;
  cwd: string;
}

export interface Releases {
  /** Logs `release.created`; `expiresAt` null until a PTY delivery is confirmed (spec 1.5). */
  create(target: ReleaseTarget, expiresAt: string | null): ReleaseRow;
  /** The release that covers this call now, if any (spec 2.2 step 2). */
  find(q: ReleaseLookup): ReleaseRow | undefined;
  /** Binds a `created` release to the first `tool_use_id` that presents it (`release.used`). */
  claim(release: ReleaseRow, toolUseId: string, via: AskerVia): void;
  /** Expires every `created` release (of one session, when given); returns their case ids. */
  expireAll(filter: { sessionId?: string }, reason: ReleaseExpiredPayload['reason']): string[];
  /** The newest release of a case. */
  latestOfCase(caseId: string): ReleaseRow | undefined;
  /** The expiry of a release whose clock starts at `at`. */
  expiryFrom(at: Date): string;
}

export function createReleases(deps: { store: Store; clock: () => Date }): Releases {
  const { store } = deps;
  const append = (
    type: 'release.created' | 'release.used' | 'release.expired',
    payload: unknown,
    row: { sessionId: string },
  ): void => {
    store.append({
      id: randomUUID(),
      type,
      at: deps.clock().toISOString(),
      sessionId: row.sessionId,
      payload,
    });
  };
  const ids = (sql: string, ...values: string[]): string[] =>
    store.db
      .prepare<string[], { id: string }>(sql)
      .all(...values)
      .map((r) => r.id);

  return {
    create: (target, expiresAt) => {
      const releaseId = randomUUID();
      store.append({
        id: randomUUID(),
        type: 'release.created',
        at: deps.clock().toISOString(),
        sessionId: target.sessionId,
        ...(target.projectId === null ? {} : { projectId: target.projectId }),
        payload: {
          releaseId,
          caseId: target.caseId,
          sessionId: target.sessionId,
          inputHash: target.inputHash,
          cwd: target.cwd,
          expiresAt,
        },
      });
      const row = getRelease(store.db, releaseId);
      if (!row) throw new Error(`release ${releaseId} was not stored`);
      return row;
    },
    find: (q) => findRelease(store.db, { ...q, now: deps.clock().toISOString() }),
    claim: (release, toolUseId, via) => {
      if (release.state !== 'created') return;
      append('release.used', { releaseId: release.id, usedBy: toolUseId, via }, release);
    },
    expireAll: (filter, reason) => {
      const found =
        filter.sessionId === undefined
          ? ids(`SELECT id FROM releases WHERE state = 'created' ORDER BY created_at, id`)
          : ids(
              `SELECT id FROM releases WHERE state = 'created' AND session_id = ?
                 ORDER BY created_at, id`,
              filter.sessionId,
            );
      const caseIds: string[] = [];
      for (const id of found) {
        const row = getRelease(store.db, id);
        if (!row) continue;
        append('release.expired', { releaseId: id, reason }, row);
        caseIds.push(row.caseId);
      }
      return caseIds;
    },
    latestOfCase: (caseId) => {
      const [id] = ids(
        'SELECT id FROM releases WHERE case_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        caseId,
      );
      return id === undefined ? undefined : getRelease(store.db, id);
    },
    expiryFrom: (at) => new Date(at.getTime() + RELEASE_TTL_S * 1000).toISOString(),
  };
}
