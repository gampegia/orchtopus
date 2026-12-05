import { describe, expect, it } from 'vitest';
import type { CaseKind } from '../../shared/cases';
import type { NotifyCase } from './rules';
import { buildToast, groupIdFor, toastXml } from './toast-xml';

const BODY = 'A session needs you. Open Orchtopus.';

function golden(title: string, id: string, scenario = ''): string {
  return (
    `<toast launch="case=${id}" activationType="foreground"${scenario}>` +
    `<visual><binding template="ToastGeneric"><text>${title}</text><text>${BODY}</text></binding></visual>` +
    `</toast>`
  );
}

function notifyCase(overrides: Partial<NotifyCase> = {}): NotifyCase {
  return { id: 'c-42', kind: 'permission', projectId: 'acme-app', live: true, ...overrides };
}

describe('toastXml', () => {
  it('writes the permission toast', () => {
    expect(toastXml('permission', 'c-42', false)).toBe(golden('Permission needed', 'c-42'));
  });

  it('writes the title of each kind', () => {
    expect(toastXml('danger', 'c-1', false)).toBe(golden('Dangerous command waiting', 'c-1'));
    expect(toastXml('question', 'c-2', false)).toBe(golden('Question from Claude', 'c-2'));
    expect(toastXml('stalled', 'c-3', false)).toBe(golden('Session stalled', 'c-3'));
  });

  it('has no scenario attribute without the opt-in, danger included', () => {
    const kinds: CaseKind[] = ['permission', 'question', 'danger', 'stalled', 'auto-block'];
    for (const kind of kinds) {
      expect(toastXml(kind, 'c-42', false)).not.toContain('scenario');
    }
  });

  it('writes scenario="urgent" only for danger with the opt-in', () => {
    expect(toastXml('danger', 'c-1', true)).toBe(
      golden('Dangerous command waiting', 'c-1', ' scenario="urgent"'),
    );
    for (const kind of [
      'permission',
      'question',
      'stalled',
      'auto-block',
      'auto-paused',
    ] as const) {
      expect(toastXml(kind, 'c-1', true)).not.toContain('scenario');
    }
  });

  it('has no actions, header, input field or reply', () => {
    for (const kind of ['permission', 'question', 'danger', 'stalled'] as const) {
      const xml = toastXml(kind, 'c-42', true);
      for (const word of ['<actions', '<action ', '<header', '<input', 'hasReply', 'protocol']) {
        expect(xml).not.toContain(word);
      }
    }
  });

  it('refuses an id outside the pattern instead of escaping it', () => {
    expect(() => toastXml('permission', 'c"><actions/>', false)).toThrow();
  });
});

describe('groupIdFor', () => {
  it('is the first 16 hex characters of the SHA-256 of the project id', () => {
    // The first 16 hex characters of sha256("acme-app"), computed with node:crypto.
    expect(groupIdFor('acme-app')).toBe('7ebd5fef52a51aab');
    expect(groupIdFor('acme-app')).toBe(groupIdFor('acme-app'));
    expect(groupIdFor('acme-app')).not.toBe(groupIdFor('acme-web'));
    expect(groupIdFor('acme-app')).not.toContain('acme');
  });
});

describe('buildToast', () => {
  it('returns the XML, the case id as tag and an opaque group id', () => {
    const toast = buildToast(notifyCase(), { urgentForDanger: false });
    expect(toast).toEqual({
      toastXml: golden('Permission needed', 'c-42'),
      id: 'c-42',
      groupId: groupIdFor('acme-app'),
    });
  });

  it('leaves the project name and any command out of the XML and the options', () => {
    // The case carries the project; the command never reaches NotifyCase, but a hostile caller
    // could still stuff text into the object.
    const hostile = { ...notifyCase({ kind: 'danger' }), command: 'git push --force' };
    const toast = buildToast(hostile, { urgentForDanger: false });
    const text = JSON.stringify(toast);
    expect(text).not.toContain('acme-app');
    expect(text).not.toContain('git push --force');
    expect(text).not.toContain('push');
  });

  it('titles the kinds that are off by default too', () => {
    expect(toastXml('auto-block', 'c-1', false)).toContain('<text>Session blocked</text>');
    expect(toastXml('auto-paused', 'c-1', false)).toContain('<text>Session paused</text>');
  });

  it('writes no groupTitle', () => {
    const toast = buildToast(notifyCase(), { urgentForDanger: false });
    expect(toast).not.toBeNull();
    expect(Object.keys(toast ?? {}).sort()).toEqual(['groupId', 'id', 'toastXml']);
    expect(JSON.stringify(toast)).not.toContain('groupTitle');
  });

  it('writes the urgent scenario for danger only with the opt-in', () => {
    const off = buildToast(notifyCase({ kind: 'danger' }), { urgentForDanger: false });
    const on = buildToast(notifyCase({ kind: 'danger' }), { urgentForDanger: true });
    expect(off?.toastXml).not.toContain('scenario');
    expect(on?.toastXml).toContain('scenario="urgent"');
  });

  it('gives null for an id outside ^[A-Za-z0-9._:-]{1,64}$', () => {
    const bad = ['', 'a b', 'a"b', 'a<b', 'a&b', 'a/b', 'é', 'x'.repeat(65), 'a\u0000b', 'a\nb'];
    for (const id of bad) {
      expect(
        buildToast(notifyCase({ id }), { urgentForDanger: false }),
        JSON.stringify(id),
      ).toBeNull();
    }
    for (const id of ['a', 'x'.repeat(64), 'c-42', 'a.b_c:d-e']) {
      expect(buildToast(notifyCase({ id }), { urgentForDanger: false }), id).not.toBeNull();
    }
  });
});
