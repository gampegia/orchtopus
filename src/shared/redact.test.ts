import { describe, expect, it } from 'vitest';
import { isSecretShaped, redact, redactUrls, REDACTED, stripCredentials } from './redact';

// Token-shaped test values are built at run time, so secret scanners do not flag this file.
const fake = (prefix: string, body: string): string => prefix + body;
const GHP = fake('ghp', `_${'A1b2'.repeat(9)}`);
const GITHUB_PAT = fake('github_pat', `_${'11AAAAAAA0'.repeat(3)}_${'x9'.repeat(15)}`);
const GLPAT = fake('glpat', `-${'aB3d'.repeat(5)}`);
const SK_ANT = fake('sk-ant', `-api03-${'Zy9_'.repeat(10)}`);
const AKIA = fake('AKIA', 'IOSFODNN7DEMO0AB');
const XOXB = fake('xoxb', `-1234567890-${'abcdEFGH12'.repeat(2)}`);
const JWT = [
  fake('eyJ', 'hbGciOiJIUzI1NiJ9'),
  fake('eyJ', 'zdWIiOiJkZW1vIn0'),
  'c2lnbmF0dXJlLWRlbW8tdmFsdWU',
].join('.');

describe('stripCredentials', () => {
  it.each([
    [
      'https://x-access-token:FAKE_TOKEN@github.com/acme/acme-app.git',
      'https://github.com/acme/acme-app.git',
    ],
    [
      'https://user@gitlab.com/acme/acme-web.git?private_token=x',
      'https://gitlab.com/acme/acme-web.git',
    ],
    ['http://user:pw@example.test/acme.git', 'http://example.test/acme.git'],
    ['ssh://git:pw@host/acme.git', 'ssh://git@host/acme.git'],
    ['ssh://git@host/acme.git', 'ssh://git@host/acme.git'],
    ['git@github.com:acme/acme-app.git', 'git@github.com:acme/acme-app.git'],
    ['C:\\repos\\remote.git', 'C:\\repos\\remote.git'],
    ['https://github.com/acme/acme-app.git', 'https://github.com/acme/acme-app.git'],
  ])('%s -> %s', (input, expected) => {
    expect(stripCredentials(input)).toBe(expected);
  });

  it('drops the user info of an unparsable http URL', () => {
    expect(stripCredentials('https://a:FAKE_TOKEN@[bad/acme.git')).not.toContain('FAKE_TOKEN');
  });
});

describe('redactUrls', () => {
  it('removes credentials from URLs inside free text', () => {
    const text =
      "fatal: unable to access 'https://x-access-token:FAKE_TOKEN@github.com/acme/acme-app.git/': error";
    const out = redactUrls(text);
    expect(out).not.toContain('FAKE_TOKEN');
    expect(out).toContain('https://github.com/acme/acme-app.git/');
  });
});

describe('redact', () => {
  it('removes URL credentials like redactUrls', () => {
    const out = redact('git clone https://user:FAKE_TOKEN@github.com/acme/acme-app.git');
    expect(out).toBe('git clone https://github.com/acme/acme-app.git');
  });

  it('Authorization: Bearer loses the value', () => {
    const value = 'abc123.def-456_ghi';
    const out = redact(`curl -H "Authorization: Bearer ${value}" https://example.test/api`);
    expect(out).not.toContain(value);
    expect(out).toContain(`Authorization: Bearer ${REDACTED}`);
    expect(redact(`Authorization: Basic ${value}`)).toBe(`Authorization: Basic ${REDACTED}`);
  });

  it.each([
    ['ghp_', GHP],
    ['github_pat_', GITHUB_PAT],
    ['glpat-', GLPAT],
    ['sk-ant-', SK_ANT],
    ['AKIA', AKIA],
    ['xoxb-', XOXB],
    ['three-part JWT', JWT],
  ])('a %s token is replaced', (_shape, token) => {
    const out = redact(`echo ${token} | tool --stdin`);
    expect(out).toBe(`echo ${REDACTED} | tool --stdin`);
  });

  it.each([
    ['API_TOKEN=x', `API_TOKEN=${REDACTED}`],
    ['password: x', `password: ${REDACTED}`],
    ['MY_SECRET_KEY="a b" npm start', `MY_SECRET_KEY=${REDACTED} npm start`],
    ["$env:GITHUB_TOKEN = 'abc def'", `$env:GITHUB_TOKEN = ${REDACTED}`],
    ['tool --token=abc', `tool --token=${REDACTED}`],
    ['{"password": "hunter2"}', `{"password": ${REDACTED}}`],
  ])('%s keeps the name and loses the value', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it('extraSecrets are replaced and an empty string is ignored', () => {
    const token = 'f'.repeat(64);
    expect(redact(`x-orchtopus ${token} end`, [token, ''])).toBe(`x-orchtopus ${REDACTED} end`);
    expect(redact('plain text', [''])).toBe('plain text');
  });

  it('redact is idempotent', () => {
    const inputs = [
      `Authorization: Bearer abc ${GHP} ${JWT}`,
      'API_TOKEN=x password: y MY_SECRET_KEY="a b"',
      'https://user:pw@example.test/x?token=1',
      `${AKIA} ${XOXB} ${SK_ANT} ${GLPAT} ${GITHUB_PAT}`,
    ];
    for (const input of inputs) {
      const once = redact(input);
      expect(redact(once)).toBe(once);
    }
  });

  it('isSecretShaped equals redact changing the text', () => {
    const inputs = [
      'npm test',
      `echo ${GHP}`,
      'API_TOKEN=x',
      'git push -u origin upload-fix',
      `password: ${REDACTED}`,
      'Authorization: Bearer abc',
    ];
    for (const input of inputs) {
      expect(isSecretShaped(input)).toBe(redact(input) !== input);
    }
    expect(isSecretShaped(`echo ${GHP}`)).toBe(true);
    expect(isSecretShaped('npm test')).toBe(false);
  });

  it('plain commands stay unchanged', () => {
    for (const command of [
      'npm install --save-dev vitest',
      'git push -u origin upload-fix',
      'git commit -m "fix: token refresh in report-export"',
      'Get-ChildItem -Path C:\\work\\acme-app -Recurse',
      'npx vitest run src/shared/redact.test.ts',
      'node scripts/keygen.mjs --out keys',
    ]) {
      expect(redact(command)).toBe(command);
    }
  });
});
