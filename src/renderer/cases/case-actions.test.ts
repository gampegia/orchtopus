import { describe, expect, it } from 'vitest';
import { WAIT_ENDED_TEXT } from '../../shared/api-types';
import { ApiRequestError } from '../api/client';
import { createFakeApi } from '../test-helpers/fake-api';
import { createCaseActions } from './case-actions';

function setup() {
  const api = createFakeApi();
  const opened: string[] = [];
  const actions = createCaseActions(api.client, {
    openTerminal: (sessionId) => {
      opened.push(sessionId);
    },
  });
  return { api, actions, opened };
}

describe('createCaseActions', () => {
  it('allow posts the decision with holdMs null', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await expect(actions.decide('c1', { kind: 'allow' })).resolves.toEqual({ ok: true });
    expect(api.calls).toEqual([
      {
        method: 'POST',
        path: '/v1/cases/c1/decision',
        body: { decision: { kind: 'allow' }, holdMs: null },
      },
    ]);
  });

  it('a danger hold posts holdMs 1000 or more', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await actions.decide('c1', { kind: 'allow' }, 1000);
    const body = api.calls[0]?.body as { holdMs: number };
    expect(body.holdMs).toBe(1000);
  });

  it('deny with an empty note sends note null', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await actions.decide('c1', { kind: 'deny', note: '   ', stop: true });
    expect(api.calls[0]?.body).toEqual({
      decision: { kind: 'deny', note: null, stop: true },
      holdMs: null,
    });
  });

  it('deny keeps a written note', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await actions.decide('c1', { kind: 'deny', note: 'use pnpm', stop: false });
    expect(api.calls[0]?.body).toEqual({
      decision: { kind: 'deny', note: 'use pnpm', stop: false },
      holdMs: null,
    });
  });

  it('dismiss posts { kind: dismiss }', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await actions.decide('c1', { kind: 'dismiss' });
    expect(api.calls[0]?.body).toEqual({ decision: { kind: 'dismiss' }, holdMs: null });
  });

  it('a 409 gives "Already answered in the terminal"', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', new ApiRequestError(409, 'conflict'));
    await expect(actions.decide('c1', { kind: 'allow' })).resolves.toEqual({
      ok: false,
      message: 'Already answered in the terminal',
      waitEnded: false,
    });
  });

  it('a 409 wait-ended gives the server text and waitEnded', async () => {
    const { api, actions } = setup();
    const body = { error: WAIT_ENDED_TEXT, code: 'wait-ended' };
    api.reply('/v1/cases/c1/decision', new ApiRequestError(409, WAIT_ENDED_TEXT, undefined, body));
    await expect(actions.decide('c1', { kind: 'allow' })).resolves.toEqual({
      ok: false,
      message: 'The wait ended before your answer arrived. Answer in the terminal.',
      waitEnded: true,
    });
  });

  it('another error gives its message', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', new ApiRequestError(422, 'The hold was too short.'));
    await expect(actions.decide('c1', { kind: 'allow' }, 200)).resolves.toEqual({
      ok: false,
      message: 'The hold was too short.',
      waitEnded: false,
    });
  });

  it('sends no second POST while one is pending', async () => {
    const { api, actions } = setup();
    const first = actions.decide('c1', { kind: 'allow' });
    const second = actions.decide('c1', { kind: 'allow' });
    expect(api.calls).toHaveLength(1);
    api.reply('/v1/cases/c1/decision', {});
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(api.calls).toHaveLength(1);
  });

  it('refuses a different answer while one is pending, and sends nothing', async () => {
    const { api, actions } = setup();
    const first = actions.decide('c1', { kind: 'allow' });
    const second = actions.decide('c1', { kind: 'deny', note: null, stop: false });
    await expect(second).resolves.toEqual({
      ok: false,
      message: 'Still sending the last answer',
      waitEnded: false,
    });
    expect(api.calls).toHaveLength(1);
    api.reply('/v1/cases/c1/decision', {});
    await expect(first).resolves.toEqual({ ok: true });
  });

  it('a 409 on stop returns the server message, not the terminal text', async () => {
    const { api, actions } = setup();
    api.reply('/v1/sessions/s1/stop', new ApiRequestError(409, 'This session is still starting.'));
    await expect(actions.stopSession('s1')).resolves.toEqual({
      ok: false,
      message: 'This session is still starting.',
      waitEnded: false,
    });
  });

  it('a 409 on redeliver says it was answered in the terminal', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/redeliver', new ApiRequestError(409, 'conflict'));
    await expect(actions.sendAgain('c1')).resolves.toEqual({
      ok: false,
      message: 'Already answered in the terminal',
      waitEnded: false,
    });
  });

  it('allows a new call once the first has settled', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/decision', {});
    await actions.decide('c1', { kind: 'allow' });
    await actions.decide('c1', { kind: 'allow' });
    expect(api.calls).toHaveLength(2);
  });

  it('sendAgain posts { holdMs: null } to the redeliver route', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/redeliver', {});
    await actions.sendAgain('c1');
    expect(api.calls[0]).toEqual({
      method: 'POST',
      path: '/v1/cases/c1/redeliver',
      body: { holdMs: null },
    });
  });

  it('sendAgain on a danger case posts holdMs 1000 or more', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/c1/redeliver', {});
    await actions.sendAgain('c1', 1000);
    expect((api.calls[0]?.body as { holdMs: number }).holdMs).toBe(1000);
  });

  it('stopSession posts to the M1 stop route', async () => {
    const { api, actions } = setup();
    api.reply('/v1/sessions/s1/stop', {});
    await expect(actions.stopSession('s1')).resolves.toEqual({ ok: true });
    expect(api.calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s1/stop' });
  });

  it('openTerminal calls the hook', () => {
    const { actions, opened } = setup();
    actions.openTerminal('s1');
    expect(opened).toEqual(['s1']);
  });

  it('encodes ids in the path', async () => {
    const { api, actions } = setup();
    api.reply('/v1/cases/a%2Fb/decision', {});
    await actions.decide('a/b', { kind: 'allow' });
    expect(api.calls[0]?.path).toBe('/v1/cases/a%2Fb/decision');
  });
});
