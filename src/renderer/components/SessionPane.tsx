import type { SessionView } from '../../shared/api-types';
import { CaseRegion } from './CaseRegion';
import { SessionHeader } from './SessionHeader';
import { TerminalView } from './TerminalView';

/**
 * Header, the case region (decision card and Then strip) and the live terminal of the selected
 * session. All three are keyed by the session id, so their local state (error text, stopping
 * flag, remove dialog, card, terminal) never carries over to the next session the user selects.
 */
export function SessionPane({ session }: { session: SessionView }): React.JSX.Element {
  return (
    <section className="panel session-pane" aria-label={session.task}>
      <SessionHeader key={`${session.id}:header`} session={session} />
      <CaseRegion key={`${session.id}:cases`} sessionId={session.id} />
      <TerminalView key={`${session.id}:terminal`} session={session} />
    </section>
  );
}
