// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';
import type { SessionView } from '../../shared/api-types';
import { ConfirmRemoveDialog } from './ConfirmRemoveDialog';

afterEach(cleanup);

const session = {
  id: 'session-1',
  task: 'upload-fix',
  branch: 'feat/upload-fix',
  worktreePath: 'C:\\work\\acme-app-upload-fix',
} as SessionView;

describe('ConfirmRemoveDialog', () => {
  it('says what a failed remove leaves behind', () => {
    render(<ConfirmRemoveDialog session={session} open onOpenChange={vi.fn()} />);
    // getByText throws when the text is missing.
    screen.getByText(
      'If a check fails, nothing is stopped or deleted. If the folder cannot be deleted after the stop, the session stays stopped and the folder is kept.',
    );
  });
});
