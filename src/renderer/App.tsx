import { useEffect } from 'react';
import { AddProjectDialog } from './components/AddProjectDialog';
import { AppLayout } from './components/AppLayout';
import { NewSessionDialog } from './components/NewSessionDialog';
import { QuitSheetHost } from './components/QuitSheet';
import { SettingsDialog } from './components/SettingsDialog';
import { SetupCheckDialog } from './components/SetupCheckDialog';
import { handleAppKey } from './app-keys';
import { useAppStore } from './state/store';

/** App keys that work anywhere in the window, the terminal included (the terminal passes them on). */
function useAppKeys(): void {
  useEffect(() => {
    window.addEventListener('keydown', handleAppKey);
    return () => {
      window.removeEventListener('keydown', handleAppKey);
    };
  }, []);
}

export function App(): React.JSX.Element {
  useAppKeys();
  return (
    <>
      <AppLayout />
      <Dialogs />
      <QuitSheetHost />
    </>
  );
}

/** The dialog the shell asked for through the store, at most one at a time. */
function Dialogs(): React.JSX.Element | null {
  const dialog = useAppStore((store) => store.dialog);
  const projects = useAppStore((store) => store.state.projects);
  const closeDialog = useAppStore((store) => store.closeDialog);
  if (dialog === null) return null;
  if (dialog.kind === 'add-project') return <AddProjectDialog onClose={closeDialog} />;
  if (dialog.kind === 'settings') return <SettingsDialog onClose={closeDialog} />;
  // A project removed while its dialog was open: nothing is left to show.
  const project = projects.find((p) => p.id === dialog.projectId);
  if (project === undefined) return null;
  return dialog.kind === 'new-session' ? (
    <NewSessionDialog key={project.id} project={project} onClose={closeDialog} />
  ) : (
    <SetupCheckDialog key={project.id} project={project} onClose={closeDialog} />
  );
}
