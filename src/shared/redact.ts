// The one redaction helper (spec 5.4) for logs, errors, CLI stderr, event payloads, park
// records and toasts: URL credentials, Authorization values, known token shapes, assignments
// to names that contain TOKEN, SECRET, PASSWORD or KEY, and the app's own tokens.
// Pure: the guard bundle inlines it, so it imports nothing. Redacting twice changes nothing.

/** What a removed value becomes. */
export const REDACTED = '[redacted]';

const HTTP_URL = /^https?:\/\//i;
const SSH_URL = /^(?:ssh|git\+ssh|ssh\+git):\/\//i;

function dropUserInfo(url: string): string {
  return url.replace(/^([a-z+]+:\/\/)[^@/]*@/i, '$1');
}

/**
 * Removes credentials from a Git remote URL (Review Focus 4 of M1). http(s) URLs lose user,
 * password and query; ssh:// URLs lose the password only; the scp form (`git@host:path`) and
 * local paths stay as they are.
 */
export function stripCredentials(url: string): string {
  if (HTTP_URL.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      return parsed.toString();
    } catch {
      return dropUserInfo(url).replace(/\?.*$/s, '');
    }
  }
  if (SSH_URL.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.password = '';
      return parsed.toString();
    } catch {
      return url.replace(/^([a-z+]+:\/\/[^:@/]*):[^@/]*@/i, '$1@');
    }
  }
  return url;
}

/** Strips credentials from every URL that appears inside free text (git stderr). */
export function redactUrls(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, (match) => stripCredentials(match));
}

/** Known token shapes; each match is replaced whole. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g,
];

/** `Authorization: Bearer <value>` and the like: header name and scheme stay, the value goes. */
const AUTHORIZATION =
  /\b(Authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s"',;]+/gi;
/** A bearer token outside an Authorization header. */
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/**
 * `NAME=value`, `NAME: value`, `"name": "value"` where NAME contains a secret word. The name and
 * the separator stay; a quoted value goes whole, quotes included.
 */
const ASSIGNMENT =
  /\b([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY)[A-Za-z0-9_]*)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"'&|;,)}]+)/gi;

/**
 * The text with every secret-shaped part replaced by `REDACTED`. `extraSecrets` are exact
 * values to remove as well (the app's own tokens); empty strings are ignored.
 */
export function redact(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (secret.length > 0) out = out.split(secret).join(REDACTED);
  }
  out = redactUrls(out);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, REDACTED);
  out = out.replace(AUTHORIZATION, (_match, prefix: string) => `${prefix}${REDACTED}`);
  out = out.replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  return out.replace(
    ASSIGNMENT,
    (_match, name: string, separator: string) => `${name}${separator}${REDACTED}`,
  );
}

/** True when `redact` would change the text. */
export function isSecretShaped(text: string): boolean {
  return redact(text) !== text;
}
