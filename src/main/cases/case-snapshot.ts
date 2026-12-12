// The case part of the app snapshot (`GET /v1/state` and the first stream message). It is built
// from the inbox with `keepCases`, the same function the client applies to every `case`
// message, so a client that follows the stream and a client that fetches the snapshot agree.
import type { AppSnapshot } from '../../shared/api-types';
import { keepCases } from '../../shared/client-state';
import type { CaseService } from './types';

export type CaseSnapshotFields = Pick<AppSnapshot, 'cases' | 'needsYou' | 'notices'>;

export function caseSnapshotFields(cases: Pick<CaseService, 'inbox'>): CaseSnapshotFields {
  const inbox = cases.inbox();
  return {
    cases: keepCases([...inbox.needsYou, ...inbox.fyi, ...inbox.recent]),
    needsYou: inbox.count,
    notices: inbox.notices,
  };
}
