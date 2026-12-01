import { TriangleAlert } from 'lucide-react';
import { STATE_LABEL, countStates, statusNotices } from '../../shared/state-words';
import { useNeedsYou } from '../cases/use-needs-you';
import { useAppStore } from '../state/store';
import { Lamp } from './Lamp';

/**
 * Bottom bar: the needs-you count and the other state counts in words, then connection, Claude
 * Code and spool notices. The needs-you entry reads the one count, never the session words.
 */
export function StatusBar(): React.JSX.Element {
  const connection = useAppStore((store) => store.connection);
  const ready = useAppStore((store) => store.state.ready);
  const status = useAppStore((store) => store.state.status);
  const sessions = useAppStore((store) => store.state.sessions);
  const needsYou = useNeedsYou();
  // The needs-you entry comes from the count (cases), so it can say "not known yet".
  const counts = ready ? countStates(sessions).filter((entry) => entry.word !== 'needs-you') : [];
  const hasNeedsYou = needsYou.count !== 0;
  const notices = statusNotices({ connection, ready, status });
  return (
    <footer className="statusbar">
      {(hasNeedsYou || counts.length > 0) && (
        <ul className="status-group" aria-label="Session states">
          {hasNeedsYou && (
            <li
              key={`needs-you-${String(needsYou.count)}`}
              className="status-count"
              data-word="needs-you"
            >
              <Lamp word={needsYou.ring ? 'idle' : 'needs-you'} />
              {needsYou.count === null ? (
                <span>{needsYou.text}</span>
              ) : (
                <span>
                  <span className="num">{needsYou.count}</span> {STATE_LABEL['needs-you']}
                </span>
              )}
            </li>
          )}
          {counts.map(({ word, count }) => (
            <li key={`${word}-${String(count)}`} className="status-count" data-word={word}>
              <Lamp word={word} />
              <span>
                <span className="num">{count}</span> {STATE_LABEL[word]}
              </span>
            </li>
          ))}
        </ul>
      )}
      {(hasNeedsYou || counts.length > 0) && <span className="status-sep" aria-hidden="true" />}
      <ul className="status-group" aria-label="App status">
        {notices.map((notice) => (
          <li key={notice.text} className={notice.problem ? 'status-item problem' : 'status-item'}>
            {notice.problem && (
              <TriangleAlert className="icon-tiny" strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>{notice.text}</span>
          </li>
        ))}
      </ul>
    </footer>
  );
}
