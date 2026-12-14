import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { TerminalRegistry } from '../../adapter/terminals';
import { makeTempDir, type TempDir } from '../../store/testing';
import { HttpError } from '../router';
import { routeRequest } from '../testing';
import { createKeystrokeClock, createTerminalRoutes, keystrokeKind } from './terminals';

let temp: TempDir;
let opened: string[];

const registry = {
  openTrust: (cwd: string) => {
    opened.push(cwd);
    return Promise.resolve('trust-1');
  },
  closeTrust: () => Promise.resolve(true),
} as unknown as TerminalRegistry;

function trust(path: string): Promise<unknown> {
  const handler = createTerminalRoutes({ registry })['POST /v1/terminals/trust'];
  if (handler === undefined) throw new Error('route missing');
  return handler(routeRequest({ body: { path } }));
}

beforeEach(() => {
  temp = makeTempDir();
  opened = [];
});

afterEach(() => {
  temp.remove();
});

describe('POST /v1/terminals/trust', () => {
  it('opens the terminal in the real path it checked, not in the junction it was given', async () => {
    const real = temp.file('acme-app');
    mkdirSync(real);
    const link = temp.file('acme-link');
    symlinkSync(real, link, 'junction');
    await expect(trust(link)).resolves.toEqual({
      status: 200,
      body: { terminalId: 'trust-1' },
    });
    expect(opened).toEqual([realpathSync.native(real)]);
  });

  it('refuses a UNC path and a missing folder with 422', async () => {
    for (const path of [String.raw`\\host\share\acme-app`, temp.file('missing')]) {
      await expect(trust(path)).rejects.toBeInstanceOf(HttpError);
    }
    expect(opened).toEqual([]);
  });
});

describe('createKeystrokeClock (spec 1.5 typing pause)', () => {
  type Listener = (data: unknown, isBinary: boolean) => void;

  function fakeSocket(): { socket: WebSocket; emit: (data: string, isBinary?: boolean) => void } {
    const listeners: Listener[] = [];
    const socket = {
      on: (event: string, fn: Listener) => {
        if (event === 'message') listeners.push(fn);
        return socket;
      },
    };
    return {
      socket: socket as unknown as WebSocket,
      emit: (data, isBinary = false) => {
        for (const fn of listeners) fn(Buffer.from(data, 'utf8'), isBinary);
      },
    };
  }

  it('records the time of the last input frame from a session terminal, and only that', () => {
    let ms = 1_000;
    const inner = vi.fn();
    const clock = createKeystrokeClock({
      now: () => ms,
      sessionOf: (terminalId) => (terminalId === 'term-1' ? 'upload-fix' : null),
    });
    const handler = clock.wrap(inner);
    const session = fakeSocket();
    handler('term-1', session.socket);
    expect(inner).toHaveBeenCalledWith('term-1', session.socket);
    expect(clock.lastKeystroke('upload-fix')).toBeNull();
    session.emit(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
    session.emit('not json');
    session.emit(JSON.stringify({ type: 'input', data: 'a' }), true);
    expect(clock.lastKeystroke('upload-fix')).toBeNull();
    session.emit(JSON.stringify({ type: 'input', data: 'a' }));
    expect(clock.lastKeystroke('upload-fix')).toEqual({ at: 1_000, kind: 'other' });
    ms = 2_500;
    session.emit(JSON.stringify({ type: 'input', data: 'b\r' }));
    expect(clock.lastKeystroke('upload-fix')).toEqual({ at: 2_500, kind: 'submit' });
    // A trust terminal belongs to no session: its input changes no session's keystroke.
    ms = 4_000;
    const trust = fakeSocket();
    handler('trust-1', trust.socket);
    trust.emit(JSON.stringify({ type: 'input', data: 'c' }));
    expect(clock.lastKeystroke('upload-fix')).toEqual({ at: 2_500, kind: 'submit' });
  });

  it('counts only a lone Enter as a submit; a newline key, a paste or anything unknown is other (X11)', () => {
    expect(keystrokeKind('\r')).toBe('submit');
    expect(keystrokeKind('npm test\r')).toBe('submit');
    expect(keystrokeKind('\r', 'a')).toBe('submit');
    expect(keystrokeKind('\u0003')).toBe('interrupt');
    expect(keystrokeKind('npm te\u0003')).toBe('interrupt');
    // Alt+Enter and a set-up Shift+Enter send ESC CR: a newline, the draft stays.
    expect(keystrokeKind('\u001b\r')).toBe('other');
    expect(keystrokeKind('\r', '\u001b')).toBe('other');
    // `\` then Enter: a newline, in one frame or in two.
    expect(keystrokeKind('npm test \\\r')).toBe('other');
    expect(keystrokeKind('\r', '\\')).toBe('other');
    // A pasted multi-line text, bracketed or not.
    expect(keystrokeKind('echo a\recho b\r')).toBe('other');
    expect(keystrokeKind('echo a\necho b\r')).toBe('other');
    expect(keystrokeKind('\u001b[200~echo a\recho b\u001b[201~')).toBe('other');
    expect(keystrokeKind('\u001b[200~x\r')).toBe('other');
    expect(keystrokeKind('npm te')).toBe('other');
    expect(keystrokeKind('\r!rm')).toBe('other');
    expect(keystrokeKind('\u001b')).toBe('other');
    expect(keystrokeKind('')).toBe('other');
  });

  it('reads `\\` then Enter across two frames of the same session as a newline', () => {
    const clock = createKeystrokeClock({ now: () => 1_000, sessionOf: () => 'upload-fix' });
    const session = fakeSocket();
    clock.wrap(vi.fn())('term-1', session.socket);
    const input = (data: string) => {
      session.emit(JSON.stringify({ type: 'input', data }));
    };
    input('npm test \\');
    input('\r');
    expect(clock.lastKeystroke('upload-fix')?.kind).toBe('other');
    input('\r');
    expect(clock.lastKeystroke('upload-fix')?.kind).toBe('submit');
  });
});
