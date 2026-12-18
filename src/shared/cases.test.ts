import { describe, expect, it } from 'vitest';
import {
  CASE_TRANSITIONS,
  CLASSIFY_HOSTS,
  canTransition,
  caseKeyString,
  type CaseKey,
  type CaseKind,
  type CaseSignalKind,
  type CaseState,
  type ClassifyHost,
  type ClassifyInput,
  type CloseSignal,
} from './cases';

const STATES: readonly CaseState[] = ['open', 'decided', 'closed-elsewhere', 'parked'];
const KINDS: readonly CaseKind[] = [
  'permission',
  'question',
  'danger',
  'auto-block',
  'auto-paused',
  'stalled',
];

function key(overrides: Partial<CaseKey> = {}): CaseKey {
  return {
    sessionId: 'ses-1',
    kind: 'permission',
    toolUseId: null,
    inputHash: 'a'.repeat(64),
    cwd: 'C:\\work\\acme-app',
    askerNonce: 'nonce-1',
    ...overrides,
  };
}

describe('case transitions', () => {
  it('transition table equals spec 1.1', () => {
    expect(CASE_TRANSITIONS).toEqual({
      open: ['decided', 'closed-elsewhere', 'parked'],
      parked: ['open', 'decided', 'closed-elsewhere', 'parked'],
      decided: ['decided'],
      'closed-elsewhere': [],
    });
  });

  it('canTransition refuses every pair outside the table', () => {
    let pairs = 0;
    for (const from of STATES) {
      for (const to of STATES) {
        pairs++;
        expect(canTransition(from, to)).toBe(CASE_TRANSITIONS[from].includes(to));
      }
    }
    expect(pairs).toBe(16);
  });

  it('closed-elsewhere has no way out', () => {
    for (const to of STATES) {
      expect(canTransition('closed-elsewhere', to)).toBe(false);
      for (const kind of KINDS) expect(canTransition('closed-elsewhere', to, kind)).toBe(false);
    }
  });

  it('parked and parked to open need the danger kind when a kind is given', () => {
    for (const kind of KINDS) {
      const danger = kind === 'danger';
      expect(canTransition('open', 'parked', kind)).toBe(danger);
      expect(canTransition('parked', 'parked', kind)).toBe(danger);
      expect(canTransition('parked', 'open', kind)).toBe(danger);
      expect(canTransition('open', 'decided', kind)).toBe(true);
      expect(canTransition('open', 'closed-elsewhere', kind)).toBe(true);
      expect(canTransition('decided', 'decided', kind)).toBe(true);
    }
    expect(canTransition('open', 'parked')).toBe(true);
  });
});

describe('caseKeyString', () => {
  it('ignores inputHash, cwd and askerNonce when toolUseId is set', () => {
    const base = key({ kind: 'danger', toolUseId: 'toolu_01DEMO00000000000001' });
    const other = { ...base, inputHash: 'b'.repeat(64), cwd: 'C:\\work\\acme-web' };
    expect(caseKeyString(other)).toBe(caseKeyString(base));
    expect(caseKeyString({ ...base, askerNonce: 'nonce-2' })).toBe(caseKeyString(base));
    const withoutNonce: CaseKey = { ...base };
    delete withoutNonce.askerNonce;
    expect(caseKeyString(withoutNonce)).toBe(caseKeyString(base));
    expect(caseKeyString({ ...base, toolUseId: 'toolu_02' })).not.toBe(caseKeyString(base));
    expect(caseKeyString({ ...base, sessionId: 'ses-2' })).not.toBe(caseKeyString(base));
    expect(caseKeyString({ ...base, kind: 'auto-block' })).not.toBe(caseKeyString(base));
  });

  it('caseKeyString without toolUseId changes with inputHash, cwd and askerNonce', () => {
    const base = key();
    const keys = new Set([
      caseKeyString(base),
      caseKeyString({ ...base, inputHash: 'b'.repeat(64) }),
      caseKeyString({ ...base, cwd: 'C:\\work\\acme-web' }),
      caseKeyString({ ...base, askerNonce: 'nonce-2' }),
    ]);
    expect(keys.size).toBe(4);
  });

  it('caseKeyString is unambiguous for ids that contain a separator', () => {
    const a = key({ sessionId: 'ses|1', toolUseId: 'x' });
    const b = key({ sessionId: 'ses', toolUseId: '1|x' });
    expect(caseKeyString(a)).not.toBe(caseKeyString(b));
    const c = key({ sessionId: 'a","danger', kind: 'permission', toolUseId: 't' });
    const d = key({ sessionId: 'a', kind: 'danger', toolUseId: 't' });
    expect(caseKeyString(c)).not.toBe(caseKeyString(d));
    const e = key({ cwd: 'C:\\a', askerNonce: 'b' });
    const f = key({ cwd: 'C:\\a","b', askerNonce: '' });
    expect(caseKeyString(e)).not.toBe(caseKeyString(f));
  });
});

describe('wave-1 names', () => {
  it('session-removed is a CaseSignalKind and a CloseSignal', () => {
    const kind = 'session-removed' satisfies CaseSignalKind;
    const signal: CloseSignal = kind;
    expect(signal).toBe('session-removed');
  });

  it('a classify input may name its host; absent means tool-call', () => {
    const hosts: readonly ClassifyHost[] = CLASSIFY_HOSTS;
    expect(hosts).toEqual(['tool-call', 'skill', 'process-run']);
    const input: ClassifyInput = {
      tool: 'Bash',
      input: { command: 'npm test' },
      cwd: 'C:\\work\\acme-app',
      worktree: 'C:\\work\\acme-app',
      projectId: 'acme-app',
      host: hosts[2],
    };
    expect(input.host).toBe('process-run');
  });
});
