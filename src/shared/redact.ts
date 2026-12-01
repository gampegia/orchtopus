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

// Every pattern below runs in linear time on any input: a match can start only where a word or
// token starts (lookbehind), and the repeats that can backtrack are bounded. A test feeds
// 100 KB of pathological text through each.

/** A URL inside free text; the scheme starts a token and has at most 32 characters. */
const URL_IN_TEXT = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s'"<>]+/gi;

/** Strips credentials from every URL that appears inside free text (git stderr). */
export function redactUrls(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => stripCredentials(match));
}

/** The user info of a URL (`https://user:pass@host`); the rest of the URL stays as it is. */
const URL_USER_INFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@'"<>]+@/gi;

/** A PEM private-key block; an unclosed one is removed to the end of the text. */
const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;

/** Known token shapes; each match is replaced whole. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-proj-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g,
];

/** `Authorization: Bearer <value>` and the like: header name and scheme stay, the value goes. */
const AUTHORIZATION =
  /\b(Authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s"',;]+/gi;
/** A bearer token outside an Authorization header. */
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;
/** A `Cookie:` or `Set-Cookie:` header value, up to a quote or the end of the line. */
const COOKIE = /\b((?:Set-)?Cookie\s*:\s*)[^"'\r\n]+/gi;

/** A value: a double-quoted string (with `\"` escapes), a single-quoted one, or a bare word. */
const VALUE = String.raw`("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'&|;,)}]+)`;
/**
 * A name that contains a secret word, at most 128 characters, starting where a name starts.
 * TOKEN, SECRET, PASSWORD, PASSWD and KEY count anywhere in the name; SIG, SIGNATURE,
 * CREDENTIAL(S) and AUTH only as a whole part (`?sig=`, `X-Amz-Signature`, `AUTH_X`), so
 * `--author` and `--signal` stay.
 */
const SECRET_NAME = String.raw`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}?(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|(?<![A-Za-z0-9])(?:SIGNATURE|SIG|CREDENTIALS?|AUTH)(?![A-Za-z0-9]))[A-Za-z0-9_]{0,64})`;

/**
 * `NAME=value`, `NAME: value`, `"name": "value"` where NAME contains a secret word. The name and
 * the separator stay; a quoted value goes whole, quotes included. Names over 128 characters are
 * not read.
 */
const ASSIGNMENT = new RegExp(`${SECRET_NAME}(["']?\\s*[:=]\\s*)${VALUE}`, 'gi');

/**
 * `--token <value>`, `--api-key "<value>"`: a flag whose name is a secret word, optionally after
 * up to two words (`--auth-token`, `--client-secret`, `--github-token`), and its separate value.
 * `--sort-key size`, `--recv-keys X` and `--secret-file path` are not secrets.
 */
const SECRET_FLAG = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(--(?:[a-z0-9]{1,32}-){0,2}(?:token|secret|password|passwd|api-?key|private-key|secret-key|access-key|auth)(?![A-Za-z0-9-]))(\s+)(?!-)${VALUE}`,
  'gi',
);

/** `-u user:pass`, `--user user:pass` (curl and the like): the user stays, the password goes. */
const USER_PASSWORD = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])((?:-u|--user)\s+[^\s:"']{1,256}:)${VALUE}`,
  'g',
);

/**
 * The text with every secret-shaped part replaced by `REDACTED`. `extraSecrets` are exact
 * values to remove as well (the app's own tokens); empty strings are ignored. URLs keep their
 * form: only their user info is replaced; a secret query value goes by the assignment rule.
 */
export function redact(text: string, extraSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (secret.length > 0) out = out.split(secret).join(REDACTED);
  }
  out = out.replace(PEM_PRIVATE_KEY, REDACTED);
  out = out.replace(URL_USER_INFO, (_match, scheme: string) => `${scheme}${REDACTED}@`);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, REDACTED);
  out = out.replace(AUTHORIZATION, (_match, prefix: string) => `${prefix}${REDACTED}`);
  out = out.replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(COOKIE, (_match, prefix: string) => `${prefix}${REDACTED}`);
  out = out.replace(
    SECRET_FLAG,
    (_match, flag: string, space: string) => `${flag}${space}${REDACTED}`,
  );
  out = out.replace(USER_PASSWORD, (_match, user: string) => `${user}${REDACTED}`);
  return out.replace(
    ASSIGNMENT,
    (_match, name: string, separator: string) => `${name}${separator}${REDACTED}`,
  );
}

/** True when `redact` would change the text. */
export function isSecretShaped(text: string): boolean {
  return redact(text) !== text;
}
