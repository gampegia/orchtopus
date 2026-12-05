import { Inbox, Settings } from 'lucide-react';
import { PRODUCT_NAME } from '../../shared/product';
import { useNeedsYou } from '../cases/use-needs-you';
import { useAppStore } from '../state/store';
import { Lamp } from './Lamp';

/** The Inbox button's name in words: the count says who needs you, or that it is not known. */
function inboxName(count: number | null): string {
  if (count === null) return 'Inbox, needs you: not known yet';
  return count === 0 ? 'Inbox, nothing needs you' : `Inbox, ${String(count)} need you`;
}

/**
 * The draggable title band: brand, project of the selected session, who needs you (one count,
 * in words), and the Inbox button.
 */
export function TitleBar(): React.JSX.Element {
  const projectName = useAppStore((store) => {
    const session = store.state.sessions.find((s) => s.id === store.selectedSessionId);
    const projectId = session?.projectId ?? store.state.projects[0]?.id;
    return store.state.projects.find((project) => project.id === projectId)?.name ?? null;
  });
  const needsYou = useNeedsYou();
  const inboxOpen = useAppStore((store) => store.view === 'inbox');
  const showInbox = useAppStore((store) => store.showInbox);
  const showSessions = useAppStore((store) => store.showSessions);
  const openDialog = useAppStore((store) => store.openDialog);
  const name = inboxName(needsYou.count);
  return (
    <header className="titlebar">
      <h1 className="brand">{PRODUCT_NAME}</h1>
      {projectName !== null && <span className="titlebar-crumb">{projectName}</span>}
      <div className="titlebar-end">
        {needsYou.count !== 0 && (
          <p className="titlebar-note">
            <Lamp word={needsYou.ring ? 'idle' : 'needs-you'} />
            <span>{needsYou.text}</span>
          </p>
        )}
        <button
          type="button"
          className="btn small titlebar-inbox"
          aria-label={name}
          aria-pressed={inboxOpen}
          aria-keyshortcuts="Control+Shift+N"
          title={name}
          onClick={inboxOpen ? showSessions : showInbox}
        >
          <Inbox className="icon-small" strokeWidth={1.5} aria-hidden="true" />
          Inbox
          {needsYou.count !== null && needsYou.count > 0 && (
            <span className="inbox-badge">{needsYou.count}</span>
          )}
        </button>
        <button
          type="button"
          className="btn small ghost titlebar-settings"
          aria-label="Settings"
          title="Settings"
          onClick={() => {
            openDialog({ kind: 'settings' });
          }}
        >
          <Settings className="icon-small" strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
