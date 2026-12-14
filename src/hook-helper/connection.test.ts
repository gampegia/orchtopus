import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashToolInput } from '../shared/hash';
import { checkAnswer, connect, endpointFrom, sendHook } from './connection';
import { makeRig, SESSION, type Rig } from './testing/rig';

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.remove();
});

/** Pid of a process that has exited. */
function exitedPid(): number {
  return spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }).pid;
}

function endpoint() {
  const found = endpointFrom(rig.env);
  if (found === null) throw new Error('no endpoint');
  return found;
}

describe('endpointFrom', () => {
  it('finds the state folder through ORCHTOPUS_STATE only', () => {
    expect(endpointFrom(rig.env)?.paths.stateRoot).toBe(rig.state);
    const elsewhere = { ORCHTOPUS_DATA_DIR: rig.state, ORCHTOPUS_STATE_DIR: rig.state };
    expect(endpointFrom({ ...elsewhere, ORCHTOPUS_SESSION: SESSION })).toBeNull();
    expect(endpointFrom({ ORCHTOPUS_STATE: '', ORCHTOPUS_SESSION: SESSION })).toBeNull();
    // A relative folder would resolve against the session's working folder.
    expect(endpointFrom({ ORCHTOPUS_STATE: 'state', ORCHTOPUS_SESSION: SESSION })).toBeNull();
  });

  it('a UNC, device or drive-relative ORCHTOPUS_STATE is not reachable', () => {
    for (const root of [
      '\\\\server\\share\\state',
      '\\\\?\\C:\\state',
      '\\\\.\\C:\\state',
      '//server/share/state',
      '\\state',
    ]) {
      expect(endpointFrom({ ORCHTOPUS_STATE: root, ORCHTOPUS_SESSION: SESSION }), root).toBeNull();
    }
  });

  it('no ORCHTOPUS_SESSION means not reachable', () => {
    expect(endpointFrom({ ORCHTOPUS_STATE: rig.state })).toBeNull();
    expect(endpointFrom({ ORCHTOPUS_STATE: rig.state, ORCHTOPUS_SESSION: '' })).toBeNull();
    for (const unsafe of ['..', 'a\\..\\b', 'nul', 'abc.', 'x'.repeat(129)]) {
      expect(endpointFrom({ ORCHTOPUS_STATE: rig.state, ORCHTOPUS_SESSION: unsafe })).toBeNull();
    }
  });
});

describe('connect', () => {
  it('reads <state>\\secret\\hook-<id> and not api-token', async () => {
    const other = randomBytes(32).toString('hex');
    writeFileSync(join(rig.state, 'api-token'), other);
    const io = rig.io(['state'], '');
    const connection = await connect(io, endpoint(), 1000);
    expect(connection).not.toBeNull();
    if (connection === null) return;
    const response = await sendHook(io, connection, 'POST', '/v1/hooks/events', '{}', 1000);
    expect(response.status).toBe(202);
    expect(rig.app.tokenRequests().map((r) => r.token)).toEqual([rig.app.token]);
    expect(rig.app.tokenRequests().map((r) => r.token)).not.toContain(other);
  });

  it('sends no token when the hello signature is wrong', async () => {
    rig.app.helloBroken = true;
    const connection = await connect(rig.io(['state'], ''), endpoint(), 1000);
    expect(connection).toBeNull();
    expect(rig.app.requestsTo('/v1/hello')).toHaveLength(1);
    expect(rig.app.tokenRequests()).toEqual([]);
  });

  it('sends no token when the hello names another port or pid', async () => {
    rig.app.writeFiles({ port: rig.app.port + 1 });
    expect(await connect(rig.io(['state'], ''), endpoint(), 1000)).toBeNull();
    rig.app.writeFiles({ pid: 4 });
    expect(await connect(rig.io(['state'], ''), endpoint(), 1000)).toBeNull();
    expect(rig.app.tokenRequests()).toEqual([]);
  });

  it('sends no token when api.json names a dead pid', async () => {
    rig.app.writeFiles({ pid: exitedPid() });
    const connection = await connect(rig.io(['state'], ''), endpoint(), 1000);
    expect(connection).toBeNull();
    expect(rig.app.requests).toEqual([]);
  });

  it('is not reachable when api.json or the key is missing or damaged', async () => {
    writeFileSync(rig.app.paths.apiFile, '{"port": "x"}');
    expect(await connect(rig.io(['state'], ''), endpoint(), 1000)).toBeNull();
    rig.app.writeFiles();
    writeFileSync(rig.app.paths.decisionKeyFile, 'not a key');
    expect(await connect(rig.io(['state'], ''), endpoint(), 1000)).toBeNull();
    expect(rig.app.tokenRequests()).toEqual([]);
  });

  it('reads the token file at every check', async () => {
    const io = rig.io(['state'], '');
    const connection = await connect(io, endpoint(), 1000);
    if (connection === null) throw new Error('not connected');
    const original = rig.app.token;
    await sendHook(io, connection, 'POST', '/v1/hooks/events', '{}', 1000);
    const renewed = randomBytes(32).toString('hex');
    rig.app.writeToken(renewed);
    const response = await sendHook(io, connection, 'POST', '/v1/hooks/events', '{}', 1000);
    expect(response.status).toBe(202);
    expect(rig.app.tokenRequests().map((r) => r.token)).toEqual([original, renewed]);
  });

  it('sends nothing when the token file is gone or not a token', async () => {
    const io = rig.io(['state'], '');
    const connection = await connect(io, endpoint(), 1000);
    if (connection === null) throw new Error('not connected');
    writeFileSync(join(rig.app.paths.secretDir, `hook-${SESSION}`), 'not-a-token');
    await expect(
      sendHook(io, connection, 'POST', '/v1/hooks/events', '{}', 1000),
    ).rejects.toThrow();
    expect(rig.app.tokenRequests()).toEqual([]);
  });
});

describe('checkAnswer', () => {
  it('reads decision-key.pub at every check', () => {
    const request = {
      askerNonce: 'a'.repeat(32),
      sessionId: SESSION,
      inputHash: hashToolInput('Bash', { command: 'npm test' }),
      cwd: 'C:\\work\\acme-app',
    };
    const c = { id: 'case-1', request: { ...request } } as Parameters<typeof rig.app.signAnswer>[0];
    const signed = rig.app.signAnswer(c, 'allow', {});
    const io = rig.io(['check'], '');
    const expect1 = { caseId: 'case-1', ...request, now: rig.clock.now() };
    expect(checkAnswer(io, rig.app.paths, signed, expect1)).toMatchObject({ ok: true });
    rig.app.restart();
    expect(checkAnswer(io, rig.app.paths, signed, expect1)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });
});
