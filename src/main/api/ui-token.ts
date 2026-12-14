// The renderer's `ui` token (spec 1.2, 5.1): 32 random bytes as hex, made at each app start and
// kept in memory only. It never reaches a file.
import { randomBytes } from 'node:crypto';

export interface UiToken {
  current(): string;
  /** Replaces the token and returns the new one. */
  renew(): string;
}

function fresh(): string {
  return randomBytes(32).toString('hex');
}

export function createUiToken(): UiToken {
  let token = fresh();
  return {
    current: () => token,
    renew: () => {
      token = fresh();
      return token;
    },
  };
}
