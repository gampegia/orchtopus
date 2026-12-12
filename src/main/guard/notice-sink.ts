// Bridges guard integrity events (`integrity.changed` and `guard.restored`) into the event log
// and live stream so integrity changes surface as notices in CaseService.inbox().
import { randomUUID } from 'node:crypto';
import type { StreamMessage } from '../../shared/api-types';
import { noticeFromEvent } from '../cases/case-service-helpers';
import type { Store } from '../store/event-log';
import type { EventSink } from './integrity';

export interface IntegrityNoticeSinkDeps {
  store: Store;
  publish: (message: StreamMessage) => void;
  clock?: () => Date;
}

/** Creates an `EventSink` that appends integrity events and publishes live notices. */
export function createIntegrityNoticeSink(deps: IntegrityNoticeSinkDeps): EventSink {
  const clock = deps.clock ?? (() => new Date());
  return (type, payload) => {
    const id = randomUUID();
    const at = clock().toISOString();
    deps.store.append({ id, type, at, payload });
    if (type === 'integrity.changed') {
      const notice = noticeFromEvent({ id, at, payload: JSON.stringify(payload) });
      try {
        deps.publish({ v: 1, kind: 'notice', notice });
      } catch {
        // Notice is persisted in the event log; a failing listener must not abort the watch loop.
      }
    }
  };
}
