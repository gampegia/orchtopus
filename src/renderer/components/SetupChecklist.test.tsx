// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SetupItem } from '../../shared/api-types';
import { SetupChecklist } from './SetupChecklist';

afterEach(cleanup);

const item = (status: SetupItem['status'], id: SetupItem['id']): SetupItem => ({
  id,
  status,
  title: `Title of ${id}`,
  detail: 'Detail text',
  fix: null,
});

describe('SetupChecklist', () => {
  it('shows a word for every status and never the raw id', () => {
    render(
      <SetupChecklist
        items={[
          item('ok', 'trust'),
          item('hint', 'superpowers'),
          item('problem', 'secret-deny'),
          item('info', 'data-folder'),
        ]}
      />,
    );
    const words = screen
      .getAllByRole('listitem')
      .map((row) => row.querySelector('[data-status-word]')?.textContent);
    expect(words).toEqual(['Ready', 'Suggestion', 'Needs fixing', 'Note']);
    expect(screen.queryByText('ok')).toBeNull();
  });

  it('marks an ok item with a done check icon and the done-coloured word Ready', () => {
    render(<SetupChecklist items={[item('ok', 'trust')]} />);
    const row = screen.getByRole('listitem');
    const icon = row.querySelector('svg[data-signal="done"]');
    expect(icon).not.toBeNull();
    const word = row.querySelector('[data-status-word]');
    expect(word?.getAttribute('data-signal')).toBe('done');
    expect(word?.textContent).toBe('Ready');
  });

  it('gives no other status (hint, problem, info) a done signal', () => {
    render(
      <SetupChecklist
        items={[item('hint', 'trust'), item('problem', 'superpowers'), item('info', 'data-folder')]}
      />,
    );
    expect(document.querySelector('[data-signal="done"]')).toBeNull();
  });
});
