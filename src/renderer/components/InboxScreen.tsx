import { ArrowLeft } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { InboxView as InboxResponse } from '../../shared/api-types';
import { createCaseActions } from '../cases/case-actions';
import { buildInbox } from '../cases/inbox';
import { needsYouDisplay } from '../cases/needs-you';
import { openSessionTerminal } from '../cases/open-terminal';
import { apiClient, useAppStore } from '../state/store';
import { useNow } from '../use-now';
import { InboxView } from './InboxView';

const CLOCK_TICK_MS = 30_000;

/**
 * The inbox as a detail view of the main column, with Back. The stream keeps the lists current;
 * `GET /v1/inbox` is asked once when the view opens and only fills in what the state lacks.
 */
export function InboxScreen(): React.JSX.Element {
  const cases = useAppStore((store) => store.state.cases);
  const notices = useAppStore((store) => store.state.notices);
  const needsYou = useAppStore((store) => store.state.needsYou);
  const ready = useAppStore((store) => store.state.ready);
  const snapshotEpoch = useAppStore((store) => store.snapshotEpoch);
  const connection = useAppStore((store) => store.connection);
  const selectedCaseId = useAppStore((store) => store.selectedCaseId);
  const selectCase = useAppStore((store) => store.selectCase);
  const showSessions = useAppStore((store) => store.showSessions);
  const [fetched, setFetched] = useState<{ epoch: number; view: InboxResponse } | null>(null);

  useEffect(() => {
    if (connection !== 'connected') return;
    let current = true;
    apiClient()
      .get<InboxResponse>('/v1/inbox')
      .then((view) => {
        if (current) setFetched({ epoch: snapshotEpoch, view });
      })
      .catch(() => {
        // The live state already holds the lists; a failed fetch changes nothing on screen.
      });
    return () => {
      current = false;
    };
  }, [connection, snapshotEpoch]);

  const liveFetched = fetched?.epoch === snapshotEpoch ? fetched.view : null;
  const data = useMemo(
    () => buildInbox(cases, notices, liveFetched),
    [cases, notices, liveFetched],
  );
  const now = useNow(CLOCK_TICK_MS, cases.length);
  const actions = useMemo(
    () => createCaseActions(apiClient(), { openTerminal: openSessionTerminal }),
    [],
  );
  const count = needsYouDisplay({ needsYou, ready, connection });

  return (
    <section className="panel inbox" aria-label="Inbox">
      <header className="inbox-header">
        <button type="button" className="btn small" onClick={showSessions}>
          <ArrowLeft className="icon-small" strokeWidth={1.5} aria-hidden="true" />
          Back
        </button>
        <h2 className="inbox-title">Inbox</h2>
        {count.count !== 0 && <span className="inbox-count">{count.text}</span>}
      </header>
      <InboxView
        data={data}
        selectedId={selectedCaseId}
        onSelect={selectCase}
        actions={actions}
        now={now}
      />
    </section>
  );
}
