import { describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import type { SessionView } from '../../shared/api-types';
import { CaseRegion } from './CaseRegion';
import { SessionHeader } from './SessionHeader';
import { SessionPane } from './SessionPane';
import { TerminalView } from './TerminalView';

function session(id: string, task: string): SessionView {
  return { id, task } as SessionView;
}

function children(element: ReactElement): ReactElement[] {
  const props = element.props as { children: ReactElement | ReactElement[] };
  return Array.isArray(props.children) ? props.children : [props.children];
}

describe('SessionPane', () => {
  // Local state (error text, stopping flag, remove dialog, card, terminal) must not carry over
  // to another session, so React has to remount all three parts when the selection changes.
  it('keys the header, the case region and the terminal by session id', () => {
    const pane = SessionPane({ session: session('upload-fix-1', 'upload-fix') });
    const parts = children(pane);
    expect(parts.map((part) => part.type)).toEqual([SessionHeader, CaseRegion, TerminalView]);
    expect(parts.map((part) => part.key)).toEqual([
      'upload-fix-1:header',
      'upload-fix-1:cases',
      'upload-fix-1:terminal',
    ]);
  });

  it('gives another session other keys', () => {
    const first = children(SessionPane({ session: session('upload-fix-1', 'upload-fix') }));
    const second = children(SessionPane({ session: session('report-export-1', 'report-export') }));
    for (const [index, part] of second.entries()) {
      expect(part.key).not.toBe(first[index]?.key);
    }
  });
});
