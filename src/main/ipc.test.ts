import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import {
  IPC_CONNECTION,
  IPC_PICK_FOLDER,
  IPC_QUIT_ANSWER,
  IPC_QUIT_SHOWN,
  IPC_TAKE_PENDING_CASE,
  type NotificationTarget,
} from '../shared/preload-api';
import { isTrustedSender, registerIpc, type IpcDeps } from './ipc';

describe('isTrustedSender', () => {
  const allowed = ['app://orchtopus'];

  it('accepts a page on an allowed origin', () => {
    expect(isTrustedSender('app://orchtopus/index.html', allowed)).toBe(true);
    expect(isTrustedSender('http://127.0.0.1:5173/', ['http://127.0.0.1:5173'])).toBe(true);
  });

  it('refuses other origins, look-alikes and missing frames', () => {
    for (const url of [
      'https://evil.test/',
      'app://orchtopus.evil.test/index.html',
      'app://evil/index.html',
      'file:///C:/index.html',
      'about:blank',
      'not a url',
      '',
      undefined,
    ]) {
      expect(isTrustedSender(url, allowed)).toBe(false);
    }
  });
});

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

/** Registers the handlers on a fake ipcMain; returns them by channel and the log lines. */
function setup(): {
  handlers: Map<string, Handler>;
  logs: string[];
  picks: number[];
  quit: string[];
  pending: { target: NotificationTarget | null };
  remove: () => void;
} {
  const handlers = new Map<string, Handler>();
  const logs: string[] = [];
  const picks: number[] = [];
  const quit: string[] = [];
  const pending: { target: NotificationTarget | null } = { target: null };
  const deps: IpcDeps = {
    ipcMain: {
      handle: (channel: string, handler: Handler) => {
        handlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    pickFolder: () => {
      picks.push(1);
      return Promise.resolve('C:\\repos\\acme-app');
    },
    allowedOrigins: ['app://orchtopus'],
    connection: () => ({ baseUrl: 'http://127.0.0.1:47620', token: 'f'.repeat(64) }),
    quitGate: {
      answer: (answer) => {
        quit.push(answer);
      },
      sheetShown: () => {
        quit.push('shown');
      },
    },
    takePendingCase: () => {
      const target = pending.target;
      pending.target = null;
      return target;
    },
    log: (message) => {
      logs.push(message);
    },
  };
  const remove = registerIpc(deps);
  return { handlers, logs, picks, quit, pending, remove };
}

function eventFrom(senderFrame: { url: string; parent: unknown } | null): IpcMainInvokeEvent {
  return { senderFrame } as unknown as IpcMainInvokeEvent;
}

const topFrame = { url: 'app://orchtopus/index.html', parent: null };

describe('registerIpc', () => {
  it('answers the top frame on the app origin', async () => {
    const { handlers, picks } = setup();
    expect(handlers.get(IPC_CONNECTION)?.(eventFrom(topFrame))).toEqual({
      baseUrl: 'http://127.0.0.1:47620',
      token: 'f'.repeat(64),
    });
    await expect(handlers.get(IPC_PICK_FOLDER)?.(eventFrom(topFrame))).resolves.toBe(
      'C:\\repos\\acme-app',
    );
    expect(picks).toHaveLength(1);
  });

  it('refuses a null senderFrame, a subframe on the app origin and a foreign origin', () => {
    const { handlers, logs, picks, quit } = setup();
    const refused = [
      eventFrom(null),
      eventFrom({ url: 'app://orchtopus/index.html', parent: topFrame }),
      eventFrom({ url: 'https://evil.test/', parent: null }),
    ];
    const channels = [
      IPC_CONNECTION,
      IPC_PICK_FOLDER,
      IPC_QUIT_ANSWER,
      IPC_QUIT_SHOWN,
      IPC_TAKE_PENDING_CASE,
    ];
    for (const channel of channels) {
      for (const event of refused) {
        expect(() => handlers.get(channel)?.(event, 'quit')).toThrow('untrusted sender');
      }
    }
    expect(picks).toEqual([]);
    expect(quit).toEqual([]);
    expect(logs).toHaveLength(15);
    expect(logs.join('\n')).not.toContain('f'.repeat(64));
  });

  it('passes a quit answer and the sheet-shown message from the top frame to the gate', () => {
    const { handlers, quit } = setup();
    handlers.get(IPC_QUIT_SHOWN)?.(eventFrom(topFrame));
    handlers.get(IPC_QUIT_ANSWER)?.(eventFrom(topFrame), 'stay');
    handlers.get(IPC_QUIT_ANSWER)?.(eventFrom(topFrame), 'quit');
    expect(quit).toEqual(['shown', 'stay', 'quit']);
  });

  it('hands the pending notification target to the top frame once, then nothing', () => {
    const { handlers, pending } = setup();
    pending.target = { kind: 'open-case', caseId: 'c-42' };
    expect(handlers.get(IPC_TAKE_PENDING_CASE)?.(eventFrom(topFrame))).toEqual({
      kind: 'open-case',
      caseId: 'c-42',
    });
    expect(handlers.get(IPC_TAKE_PENDING_CASE)?.(eventFrom(topFrame))).toBeNull();
  });

  it('does not hand the pending target to an untrusted sender, and keeps it', () => {
    const { handlers, pending } = setup();
    pending.target = { kind: 'inbox' };
    expect(() =>
      handlers.get(IPC_TAKE_PENDING_CASE)?.(eventFrom({ url: 'https://evil.test/', parent: null })),
    ).toThrow('untrusted sender');
    expect(pending.target).toEqual({ kind: 'inbox' });
  });

  it('refuses a quit answer that is neither quit nor stay', () => {
    const { handlers, quit } = setup();
    for (const answer of ['QUIT', '', undefined, 1, { answer: 'quit' }]) {
      expect(() => handlers.get(IPC_QUIT_ANSWER)?.(eventFrom(topFrame), answer)).toThrow(
        'invalid answer',
      );
    }
    expect(quit).toEqual([]);
  });

  it('returns a function that removes all handlers', () => {
    const { handlers, remove } = setup();
    expect(handlers.size).toBe(5);
    remove();
    expect(handlers.size).toBe(0);
  });
});
