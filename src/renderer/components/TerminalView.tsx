// The live terminal of one session: xterm.js on the session's attach PTY. Opening calls
// POST /open once, then the terminal stream carries output, input and resize. Leaving the
// session closes only the stream; the PTY stays attached. A terminal that ended is never
// reopened by itself (Review Focus 3): the user clicks Reattach. A stopped or failed session is
// never opened by selecting it either (that would start a process and spend usage): the user
// clicks Resume, which sends `resume: true`.
import { useEffect, useRef, useState } from 'react';
import type { SessionView } from '../../shared/api-types';
import { ApiRequestError } from '../api/client';
import { apiClient, useAppStore } from '../state/store';
import { mountXterm, type TerminalHost } from '../terminal/create-xterm';
import { mayTakeFocus } from '../terminal/terminal-focus';

type Phase =
  | { kind: 'opening'; resuming: boolean }
  | { kind: 'live' }
  | { kind: 'ended'; error: string | null };

function resumable(word: SessionView['state'] | undefined): boolean {
  return word === 'stopped' || word === 'failed';
}

/** F6 in the terminal: back to the selected row, from where arrow keys and Tab work again. */
function focusSelectedRow(): void {
  document
    .querySelector<HTMLElement>('nav[aria-label="Sessions"] [role="option"][aria-selected="true"]')
    ?.focus();
}

function currentSession(id: string): SessionView | undefined {
  return useAppStore.getState().state.sessions.find((session) => session.id === id);
}

export function TerminalView({ session }: { session: SessionView }): React.JSX.Element {
  const hostRef = useRef<TerminalHost>(null);
  const [attempt, setAttempt] = useState(0);
  // Set by the Resume button for the next open only.
  const resumeNext = useRef(false);
  const [phase, setPhase] = useState<Phase>(() =>
    // A session opened in another window stays there until the user reattaches; a stopped one
    // until the user resumes it.
    session.terminal.status === 'elsewhere' || resumable(session.state)
      ? { kind: 'ended', error: null }
      : { kind: 'opening', resuming: false },
  );
  const sessionId = session.id;

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const first = currentSession(sessionId);
    if (attempt === 0 && first?.terminal.status === 'elsewhere') return;
    const resume = resumeNext.current;
    resumeNext.current = false;
    // Selecting a stopped or failed session shows the Resume button and starts nothing.
    if (!resume && resumable(first?.state)) return;

    let disposed = false;
    const { term, dispose } = mountXterm(host, { onEscape: focusSelectedRow });

    let closeSocket: (() => void) | null = null;
    const connect = (terminalId: string): void => {
      const socket = apiClient().openTerminal(terminalId, (chunk) => {
        term.write(chunk);
      });
      const input = term.onData((data) => {
        socket.input(data);
      });
      const resize = term.onResize(({ cols, rows }) => {
        socket.resize(cols, rows);
      });
      socket.onClose(() => {
        input.dispose();
        resize.dispose();
        if (!disposed) setPhase({ kind: 'ended', error: null });
      });
      socket.resize(term.cols, term.rows);
      closeSocket = () => {
        socket.close();
      };
      setPhase({ kind: 'live' });
      // Attaching is async: a row the user reached by arrow keys meanwhile keeps the focus.
      if (mayTakeFocus(document.activeElement, document.body, host.closest('.terminal-frame'))) {
        term.focus();
      }
    };

    const open = (): void => {
      apiClient()
        .post<{ terminalId: string }>(`/v1/sessions/${encodeURIComponent(sessionId)}/open`, {
          cols: term.cols,
          rows: term.rows,
          ...(resume ? { resume: true } : {}),
        })
        .then(({ terminalId }) => {
          if (!disposed) connect(terminalId);
        })
        .catch((error: unknown) => {
          if (disposed) return;
          setPhase({
            kind: 'ended',
            error: error instanceof ApiRequestError ? error.message : 'Could not open the session',
          });
        });
    };

    const live = first?.terminal;
    // A stopped or failed session always goes through open (with resume); a terminal id left
    // from its old process is dead even when its exit has not arrived yet.
    const reuse = attempt === 0 && live?.status !== 'exited' && !resumable(first?.state);
    const liveId = reuse ? (live?.id ?? null) : null;
    if (liveId !== null) connect(liveId);
    else open();

    return () => {
      disposed = true;
      closeSocket?.();
      dispose();
    };
  }, [sessionId, attempt]);

  const stopped = resumable(session.state);
  const actionLabel = stopped ? 'Resume' : 'Reattach';
  let notice: { text: string; action: boolean } | null = null;
  if (phase.kind === 'opening') {
    notice = {
      text: phase.resuming ? 'Resuming the session' : 'Attaching',
      action: false,
    };
  } else if (phase.kind === 'ended') {
    if (phase.error !== null) notice = { text: phase.error, action: true };
    else if (stopped) notice = { text: 'Session stopped', action: true };
    else if (session.terminal.status === 'elsewhere')
      notice = { text: 'Opened in another window', action: true };
    else notice = { text: 'Terminal closed', action: true };
  }

  return (
    <div className="terminal-frame">
      <div ref={hostRef} className="terminal-host" data-terminal={sessionId} />
      {notice !== null && (
        <div className="terminal-notice" role="status">
          <span>{notice.text}</span>
          {notice.action && (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                resumeNext.current = stopped;
                setPhase({ kind: 'opening', resuming: stopped });
                setAttempt((n) => n + 1);
              }}
            >
              {actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
