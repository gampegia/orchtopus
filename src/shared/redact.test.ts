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
const USER_PASS = ['admin', 'hunter2'].join(':');
const NPM = fake('npm', `_${'aB3dE5'.repeat(6)}`);
const SK_PROJ = fake('sk-proj', `-${'Ab9_'.repeat(10)}`);
const AIZA = fake('AIza', `Sy${'A1b2C3d4e5'.repeat(3)}xyz`);
// Built from parts so secret scanners do not read a key block in this file.
const PEM_KIND = ['RSA', 'PRIVATE'].join(' ');
const PEM = [
  `-----BEGIN ${PEM_KIND} KEY-----`,
  'MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu',
  `-----END ${PEM_KIND} KEY-----`,
].join('\n');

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
  it('replaces URL user info with the marker and keeps the rest of the URL', () => {
    expect(redact('git clone https://user:FAKE_TOKEN@github.com/acme/acme-app.git')).toBe(
      `git clone https://${REDACTED}@github.com/acme/acme-app.git`,
    );
    expect(redact('curl "https://x:y@Example.com/a?page=2"')).toBe(
      `curl "https://${REDACTED}@Example.com/a?page=2"`,
    );
  });

  it('never rewrites a URL without user info', () => {
    for (const command of [
      'git clone https://example.com',
      'curl https://Example.com',
      'curl "https://api.example.com/items?page=2&force=true"',
    ]) {
      expect(redact(command)).toBe(command);
      expect(isSecretShaped(command)).toBe(false);
    }
    expect(redact('curl "https://api.example.com/items?token=abc"')).toBe(
      `curl "https://api.example.com/items?token=${REDACTED}"`,
    );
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
    ['npm_', NPM],
    ['sk-proj-', SK_PROJ],
    ['AIza', AIZA],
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
    ['PASSWORD="a\\"b c" npm start', `PASSWORD=${REDACTED} npm start`],
  ])('%s keeps the name and loses the value', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it.each([
    ['tool --token abc123 --verbose', `tool --token ${REDACTED} --verbose`],
    ['tool --api-key "a b" run', `tool --api-key ${REDACTED} run`],
    [`curl -u ${USER_PASS} https://example.test`, `curl -u admin:${REDACTED} https://example.test`],
    [`curl --user ${USER_PASS} x`, `curl --user admin:${REDACTED} x`],
    ['curl -H "Cookie: session=abc; id=2" x', `curl -H "Cookie: ${REDACTED}" x`],
  ])('%s loses the value', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it('a flag value that is another flag stays', () => {
    expect(redact('tool --token --verbose')).toBe('tool --token --verbose');
  });

  it('only flags named after a secret lose their value', () => {
    for (const command of [
      'sort --sort-key size',
      'gpg --recv-keys 0123ABCD',
      'tool --secret-file C:\\work\\acme-app\\secret.json',
      'tool --keyboard us',
    ]) {
      expect(redact(command), command).toBe(command);
      expect(isSecretShaped(command), command).toBe(false);
    }
    for (const flag of [
      '--password',
      '--secret',
      '--api-key',
      '--apikey',
      '--auth-token',
      '--access-token',
      '--client-secret',
      '--github-token',
    ]) {
      expect(redact(`tool ${flag} abc123`), flag).toBe(`tool ${flag} ${REDACTED}`);
    }
  });

  it('signature and credential parameters lose their value', () => {
    expect(redact('curl "https://store.example.test/a.zip?sig=abc123&se=2026"')).toBe(
      `curl "https://store.example.test/a.zip?sig=${REDACTED}&se=2026"`,
    );
    expect(
      redact('curl "https://bucket.example.test/x?X-Amz-Signature=abc&X-Amz-Credential=AKID%2F1"'),
    ).toBe(
      `curl "https://bucket.example.test/x?X-Amz-Signature=${REDACTED}&X-Amz-Credential=${REDACTED}"`,
    );
    expect(redact('AUTH=abc tool')).toBe(`AUTH=${REDACTED} tool`);
    expect(redact('MY_CREDENTIALS: abc')).toBe(`MY_CREDENTIALS: ${REDACTED}`);
  });

  it('words that only contain sig or auth stay', () => {
    for (const command of [
      'git commit --author="Demo <demo@example.test>" -m x',
      'tool --design=compact',
      'kill -s SIGTERM 42',
      'tool --signal=TERM',
    ]) {
      expect(redact(command), command).toBe(command);
    }
  });

  it('a PEM private-key block is replaced whole, also when it is not closed', () => {
    expect(redact(`cat <<EOF\n${PEM}\nEOF`)).toBe(`cat <<EOF\n${REDACTED}\nEOF`);
    const open = PEM.split('\n').slice(0, 2).join('\n');
    expect(redact(`echo "${open}`)).toBe(`echo "${REDACTED}`);
  });

  it('runs in linear time on pathological input', () => {
    const inputs = [
      'a-'.repeat(50_000),
      'k-'.repeat(50_000),
      'KEY-'.repeat(25_000),
      'a.'.repeat(50_000),
      'key '.repeat(25_000),
      'a://'.repeat(25_000),
      'https://a'.repeat(11_000),
      'eyJ'.repeat(33_000),
      'eyJabcde.'.repeat(11_000),
      'TOKEN='.repeat(16_000),
      'KEY="'.repeat(20_000),
      'Bearer '.repeat(14_000),
      'Authorization: '.repeat(6_000),
      '-u '.repeat(33_000),
      '--token '.repeat(12_000),
      `-----BEGIN ${PEM_KIND} KEY-----`.repeat(3_000),
      'x'.repeat(100_000),
    ];
    for (const input of inputs) {
      const start = performance.now();
      redact(input);
      redactUrls(input);
      expect(performance.now() - start, input.slice(0, 12)).toBeLessThan(200);
    }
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
      `PASSWORD="a\\"b" --token abc -u a:b Cookie: x=1 ${NPM} ${SK_PROJ} ${AIZA}`,
      PEM,
      `${AKIA} ${XOXB} ${SK_ANT} ${GLPAT} ${GITHUB_PAT}`,
    ];
    for (const input of inputs) {
      const once = redact(input);
      expect(redact(once)).toBe(once);
    }
  });

  it('isSecretShaped is true only for text that holds a secret', () => {
    expect(isSecretShaped('npm test')).toBe(false);
    expect(isSecretShaped(`echo ${GHP}`)).toBe(true);
    expect(isSecretShaped('API_TOKEN=x')).toBe(true);
    expect(isSecretShaped('git push -u origin upload-fix')).toBe(false);
    expect(isSecretShaped(`password: ${REDACTED}`)).toBe(false);
    expect(isSecretShaped('Authorization: Bearer abc')).toBe(true);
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
