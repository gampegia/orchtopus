import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseEnvelope, type HookEnvelope } from '../../shared/hook-envelope';
import { openStore, readEvents, type Store } from '../store/event-log';
import { makeTempDir, type TempDir } from '../store/testing';
import { envelopeToEvent } from './envelope-event';

let temp: TempDir;
let store: Store;

beforeEach(() => {
  temp = makeTempDir();
  store = openStore(temp.file('state.db'));
});

afterEach(() => {
  store.close();
  temp.remove();
});

describe('envelopeToEvent', () => {
  it('never keeps a memory-only field, even when the envelope carries one', () => {
    const envelope: HookEnvelope = {
      v: 1,
      id: 'f0f0f0f0-0000-4000-8000-000000000001',
      at: '2026-12-01T10:00:00.000Z',
      mode: 'hook',
      hook: 'Stop',
      sessionId: null,
      cwd: null,
      fields: { stop_hook_active: false, last_assistant_message: 'assistant text' },
    };
    const event = envelopeToEvent(store.db, envelope);
    expect(event.payload).toEqual({
      hookEventName: 'Stop',
      data: { claudeSessionId: null, fields: { stop_hook_active: false } },
    });
  });

  it('a PermissionDenied reason with a seeded token reaches the log as [redacted], live and spooled (D1)', () => {
    const token = `npm_${'Ab3'.repeat(12)}`;
    for (const [index, spooled] of [false, true].entries()) {
      const envelope = parseEnvelope({
        v: 1,
        id: `f0f0f0f0-0000-4000-8000-00000000000${String(index)}`,
        at: '2026-12-14T10:00:00.000Z',
        mode: 'hook',
        hook: 'PermissionDenied',
        sessionId: null,
        cwd: null,
        fields: { reason: `[Credential Leakage] sends ${token} to a host` },
      });
      if (envelope === null) throw new Error('envelope refused');
      store.append(envelopeToEvent(store.db, envelope, { spooled }));
    }
    const log = JSON.stringify(readEvents(store.db));
    expect(log.split('[Credential Leakage] sends [redacted] to a host')).toHaveLength(3);
    expect(log).not.toContain('npm_');
  });
});
