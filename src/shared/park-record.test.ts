import { describe, expect, it } from 'vitest';
import {
  capParkCommand,
  PARK_COMMAND_MAX,
  PARK_REASON,
  parseParkRecord,
  type ParkRecord,
} from './park-record';
import { redact } from './redact';
import { TRUNCATED_MARKER } from './wire-values';

function record(overrides: Partial<ParkRecord> = {}): ParkRecord {
  return {
    v: 1,
    id: '0f6b2c1e-4b7a-4c55-9a51-3f1d2e7c8b90',
    at: '2026-12-01T10:00:00.000Z',
    sessionId: 'ses-1',
    cwd: 'C:\\work\\acme-app',
    tool: 'Bash',
    toolUseId: 'toolu_01DEMO00000000000001',
    inputHash: 'a'.repeat(64),
    commandRedacted: 'git push --force origin upload-fix',
    ruleIds: ['force-push'],
    source: 'helper',
    reason: 'deadline',
    ...overrides,
  };
}

describe('parseParkRecord', () => {
  it('parses a valid record', () => {
    expect(parseParkRecord(record())).toEqual(record());
    const guard = record({ toolUseId: null, source: 'guard', reason: 'app-unreachable' });
    expect(parseParkRecord(guard)).toEqual(guard);
    const failed = record({ reason: 'classify-failed', ruleIds: [] });
    expect(parseParkRecord(JSON.parse(JSON.stringify(failed)))).toEqual(failed);
  });

  it('null for a missing field, an unknown field or a field that holds the full command', () => {
    for (const field of Object.keys(record())) {
      const missing = Object.fromEntries(Object.entries(record()).filter(([key]) => key !== field));
      expect(parseParkRecord(missing), field).toBeNull();
    }
    expect(parseParkRecord({ ...record(), extra: 1 })).toBeNull();
    expect(parseParkRecord({ ...record(), command: 'git push --force' })).toBeNull();
    expect(parseParkRecord({ ...record(), commandFull: 'git push --force' })).toBeNull();
    expect(parseParkRecord({ ...record(), input: { command: 'git push --force' } })).toBeNull();
    // commandRedacted must already be redacted: a secret in it means it holds the full text.
    expect(parseParkRecord(record({ commandRedacted: 'API_TOKEN=x npm publish' }))).toBeNull();
  });

  it('null for a wrong value', () => {
    const wrong: Record<string, unknown>[] = [
      { v: 2 },
      { at: '2026-12-01 10:00' },
      { inputHash: 'xyz' },
      { source: 'app' },
      { reason: 'asker-gone' },
      { ruleIds: [1] },
      { toolUseId: 5 },
      { sessionId: '' },
      { id: '..\\x' },
      { id: 'a/b' },
      { id: 'CON' },
    ];
    for (const change of wrong) {
      expect(parseParkRecord({ ...record(), ...change }), JSON.stringify(change)).toBeNull();
    }
    expect(parseParkRecord(null)).toBeNull();
    expect(parseParkRecord([])).toBeNull();
    expect(parseParkRecord('x')).toBeNull();
  });

  it('commandRedacted is capped at 4 KiB plus the truncation marker', () => {
    const exact = 'x'.repeat(PARK_COMMAND_MAX);
    expect(capParkCommand(exact)).toBe(exact);
    expect(parseParkRecord(record({ commandRedacted: exact }))).not.toBeNull();
    const capped = capParkCommand('y'.repeat(PARK_COMMAND_MAX + 1000));
    expect(capped).toBe(`${'y'.repeat(PARK_COMMAND_MAX)}${TRUNCATED_MARKER}`);
    expect(parseParkRecord(record({ commandRedacted: capped }))).not.toBeNull();
    const tooLong = 'z'.repeat(PARK_COMMAND_MAX + TRUNCATED_MARKER.length + 1);
    expect(parseParkRecord(record({ commandRedacted: tooLong }))).toBeNull();
  });

  it('a capped redacted command is always accepted, wherever the cut falls', () => {
    const secrets = 'API_TOKEN=abc --token xyz Authorization: Bearer qwertyuiop PASSWORD="a b" ';
    for (let shift = 0; shift < 120; shift++) {
      const redacted = redact(`${'x'.repeat(shift)} ${secrets.repeat(200)}`);
      const capped = capParkCommand(redacted);
      expect(capped.length, String(shift)).toBeLessThanOrEqual(
        PARK_COMMAND_MAX + TRUNCATED_MARKER.length,
      );
      expect(capped.endsWith(TRUNCATED_MARKER)).toBe(true);
      expect(redact(capped), String(shift)).toBe(capped);
      expect(parseParkRecord(record({ commandRedacted: capped })), String(shift)).not.toBeNull();
    }
  });

  it('PARK_REASON is the one shared text', () => {
    expect(PARK_REASON).toBe(
      'Paused for the user. Do not run it again or work around it. Stop and wait.',
    );
  });
});
