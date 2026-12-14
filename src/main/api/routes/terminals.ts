// Trust-step terminals (spec section 2, step 4): plain `claude` in a folder, so the user can
// answer Claude Code's own trust prompt. Session terminals are opened by the session service.
//   POST   /v1/terminals/trust { path }  → { terminalId }
//   DELETE /v1/terminals/:id             → 204; trust terminals only (killed at once, nothing typed)
// Also the time of the last keystroke from an attached session terminal, which the PTY delivery
// waits on (spec 1.5 typing pause).
import { stat } from 'node:fs/promises';
import type { RawData, WebSocket } from 'ws';
import type { TerminalRegistry } from '../../adapter/terminals';
import { realpathLocal } from '../../paths/links';
import { HttpError, type RouteTable } from '../router';
import {
  DRIVE_PATH,
  parseBody,
  terminalClientMessageSchema,
  trustTerminalBodySchema,
} from '../schemas';
import type { TerminalStreamHandler } from '../streams';

/** The first size of a trust terminal; the client sends its real size on connect. */
export const TRUST_TERMINAL_SIZE = { cols: 120, rows: 30 } as const;

/** The real path of an existing local folder, or null. The real path is checked too, so a
 *  junction or symlink cannot lead to a network share, and the caller uses it, so a junction
 *  swapped after the check cannot either. */
async function localFolder(path: string): Promise<string | null> {
  if (!DRIVE_PATH.test(path)) return null;
  try {
    const real = realpathLocal(path);
    if (!DRIVE_PATH.test(real)) return null;
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function createTerminalRoutes(deps: { registry: TerminalRegistry }): RouteTable {
  const { registry } = deps;
  return {
    'POST /v1/terminals/trust': async (req) => {
      const { path } = parseBody(trustTerminalBodySchema, req.body);
      const folder = await localFolder(path);
      if (folder === null) throw new HttpError(422, 'Not an existing local folder', 'path');
      const terminalId = await registry.openTrust(folder, { ...TRUST_TERMINAL_SIZE });
      return { status: 200, body: { terminalId } };
    },

    'DELETE /v1/terminals/:id': async (req) => {
      const closed = await registry.closeTrust(req.params['id'] ?? '');
      if (!closed) throw new HttpError(404, 'No trust terminal with this id');
      return { status: 204 };
    },
  };
}

/**
 * The last keystroke of a session's attached terminal. `submit`: a lone Enter; `interrupt`: the
 * input ended with Ctrl+C; `other`: anything else, so the prompt line may hold unsent text.
 */
export interface Keystroke {
  at: number;
  kind: 'submit' | 'interrupt' | 'other';
}

export interface KeystrokeClock {
  /** The terminal stream handler with one more listener: the last input frame per session. */
  wrap(handler: TerminalStreamHandler): TerminalStreamHandler;
  /** The last keystroke into the session's attached terminal, or null. */
  lastKeystroke(sessionId: string): Keystroke | null;
}

function frameText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

const ESC = '\u001b';
const CTRL_C = '\u0003';

/**
 * What an input frame leaves on the prompt line (X11, lead decision). Only a lone Enter is a
 * submit: one `\r` at the very end, no ESC anywhere, and not after ESC or `\` (Alt+Enter,
 * Shift+Enter and `\` + Enter insert a newline in Claude Code). `before` is the last character
 * of the session's previous frame, for an Enter that arrives on its own. A paste with line
 * breaks and anything unknown is `other`: fail closed.
 */
export function keystrokeKind(data: string, before: string | null = null): Keystroke['kind'] {
  if (data.endsWith(CTRL_C)) return 'interrupt';
  if (!data.endsWith('\r') || data.indexOf('\r') !== data.length - 1) return 'other';
  if (data.includes(ESC) || data.includes('\n')) return 'other';
  const previous = data.length > 1 ? data[data.length - 2] : before;
  return previous === '\\' || previous === ESC ? 'other' : 'submit';
}

/**
 * Records the time and kind of the last keystroke per session (spec 1.5). Only well-formed
 * `input` frames count; a trust terminal (no session) is ignored. The wrapped handler still
 * checks and writes every frame itself.
 */
export function createKeystrokeClock(deps: {
  now: () => number;
  /** The session a terminal id belongs to, or null (trust terminals). */
  sessionOf: (terminalId: string) => string | null;
}): KeystrokeClock {
  const last = new Map<string, Keystroke>();
  /** The last character of each session's previous input frame (`\` then Enter). */
  const lastChar = new Map<string, string>();
  return {
    wrap: (handler) => (terminalId: string, socket: WebSocket) => {
      socket.on('message', (data: RawData, isBinary: boolean) => {
        if (isBinary) return;
        let value: unknown;
        try {
          value = JSON.parse(frameText(data));
        } catch {
          return;
        }
        const parsed = terminalClientMessageSchema.safeParse(value);
        if (!parsed.success || parsed.data.type !== 'input') return;
        const sessionId = deps.sessionOf(terminalId);
        if (sessionId === null) return;
        const text = parsed.data.data;
        last.set(sessionId, {
          at: deps.now(),
          kind: keystrokeKind(text, lastChar.get(sessionId) ?? null),
        });
        if (text !== '') lastChar.set(sessionId, text.slice(-1));
      });
      handler(terminalId, socket);
    },
    lastKeystroke: (sessionId) => last.get(sessionId) ?? null,
  };
}
