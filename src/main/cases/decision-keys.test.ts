import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAnswer, verifyHello, verifyVerdict } from '../../shared/decision-signing';
import { sha256Hex } from '../../shared/hash';
import type { AnswerBody, VerdictBody } from '../../shared/signed-types';
import { resolveDataPaths, type DataPaths } from '../data-folder';
import { makeTempDir, type TempDir } from '../store/testing';
import { createDecisionKeys } from './decision-keys';

/** Every write the module graph of this file makes through node:fs, with path and data. */
const writes = vi.hoisted(() => [] as { path: string; data: string }[]);

function record(path: unknown, data: unknown): void {
  const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  writes.push({ path: String(path), data: text });
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile: typeof actual.writeFile = (file, data, options) => {
    record(file, data);
    return actual.writeFile(file, data, options);
  };
  const appendFile: typeof actual.appendFile = (file, data, options) => {
    record(file, data);
    return actual.appendFile(file, data, options);
  };
  return { ...actual, writeFile, appendFile, default: { ...actual, writeFile, appendFile } };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
    record(file, data);
    actual.writeFileSync(file, data, options);
  };
  const appendFileSync: typeof actual.appendFileSync = (file, data, options) => {
    record(file, data);
    actual.appendFileSync(file, data, options);
  };
  return {
    ...actual,
    writeFileSync,
    appendFileSync,
    default: { ...actual, writeFileSync, appendFileSync },
  };
});

let temp: TempDir;
let paths: DataPaths;

beforeEach(() => {
  writes.length = 0;
  temp = makeTempDir();
  paths = resolveDataPaths({ env: { ORCHTOPUS_DATA_DIR: temp.dir }, appData: temp.dir });
});

afterEach(() => {
  temp.remove();
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

const NOW = new Date('2026-12-01T09:00:00.000Z');
const NONCE = 'a1b2'.repeat(8);
const INPUT_HASH = sha256Hex('Bash\ngit push --force\n{}');
const CWD = 'C:\\work\\acme-app';

function answerBody(): AnswerBody {
  return {
    v: 1,
    caseId: 'case-1',
    askerNonce: NONCE,
    sessionId: 'upload-fix',
    inputHash: INPUT_HASH,
    cwd: CWD,
    expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    outcome: 'allow',
    hookOutput: {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    },
  };
}

const expectFor = { askerNonce: NONCE, sessionId: 'upload-fix', inputHash: INPUT_HASH, cwd: CWD };

describe('createDecisionKeys', () => {
  it('writes exactly one file, decisionKeyFile, whose content is publicKeyPem', async () => {
    const keys = await createDecisionKeys({ paths });
    expect(keys.publicKeyPem).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    // Every byte written anywhere is the public key (a PEM, JWK or DER private key would differ).
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.data).toBe(keys.publicKeyPem);
    expect(filesUnder(temp.dir)).toEqual([paths.decisionKeyFile]);
    expect(readFileSync(paths.decisionKeyFile, 'utf8')).toBe(keys.publicKeyPem);
  });

  it('an answer verifies with verifyAnswer for the asker nonce', async () => {
    const keys = await createDecisionKeys({ paths });
    const signed = keys.sign(answerBody());
    const result = verifyAnswer(readFileSync(paths.decisionKeyFile, 'utf8'), signed, {
      ...expectFor,
      caseId: 'case-1',
      now: NOW,
    });
    expect(result.ok).toBe(true);
    const otherNonce = verifyAnswer(keys.publicKeyPem, signed, {
      ...expectFor,
      askerNonce: 'f'.repeat(32),
      now: NOW,
    });
    expect(otherNonce).toEqual({ ok: false, reason: 'nonce-mismatch' });
  });

  it('a verdict verifies with verifyVerdict', async () => {
    const keys = await createDecisionKeys({ paths });
    const body: VerdictBody = {
      v: 1,
      askerNonce: NONCE,
      sessionId: 'upload-fix',
      inputHash: INPUT_HASH,
      cwd: CWD,
      rulesVersion: '1',
      verdict: { kind: 'hold', ruleIds: ['force-push'] },
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    };
    const result = verifyVerdict(keys.publicKeyPem, keys.signVerdict(body), {
      ...expectFor,
      now: NOW,
    });
    expect(result.ok).toBe(true);
  });

  it('a hello verifies with verifyHello', async () => {
    const keys = await createDecisionKeys({ paths });
    const fields = { nonce: NONCE, port: 41234, pid: 4242 };
    expect(verifyHello(keys.publicKeyPem, keys.signHello(fields), fields)).toBe(true);
  });

  it('an answer signed by the first instance fails against the key of a second instance', async () => {
    const first = await createDecisionKeys({ paths });
    const signed = first.sign(answerBody());
    const second = await createDecisionKeys({ paths });
    expect(second.publicKeyPem).not.toBe(first.publicKeyPem);
    expect(readFileSync(paths.decisionKeyFile, 'utf8')).toBe(second.publicKeyPem);
    const result = verifyAnswer(second.publicKeyPem, signed, { ...expectFor, now: NOW });
    expect(result).toEqual({ ok: false, reason: 'bad-signature' });
  });
});
