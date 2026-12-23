import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { caseKeyString } from '../../shared/cases';
import type { CaseOpenedPayload } from '../../shared/events';
import type { HookEnvelope, MemoryOnlyFields } from '../../shared/hook-envelope';
import { hashToolInput, sha256Hex } from '../../shared/hash';
import { hookCaller } from '../api/testing';
import { TERMINAL_ONLY_AFTER_S } from '../timings';
import { createCaseSignals, type CaseSignals } from './signals';
import { makeCaseHarness, nonce, SESSION, WORKTREE, type CaseHarness } from './testing';

let h: CaseHarness;
let signals: CaseSignals;
/** The kinds of every signal the bridge sent. */
let spy: string[];
/** The `openDerived` calls the bridge started. */
let opening: Promise<unknown>[];
let ms: number;

beforeEach(() => {
  h = makeCaseHarness();
  ms = h.now().getTime();
  signals = makeSignals();
});

/** Signals on the current service; only the three methods signals may use (C5: no inbox). */
function makeSignals(): CaseSignals {
  const { service } = h;
  spy = [];
  opening = [];
  return createCaseSignals({
    cases: {
      signal: (x) => {
        spy.push(x.kind);
        service.signal(x);
      },
      confirmDelivery: (id, sha) => service.confirmDelivery(id, sha),
      openDerived: (r) => {
        const p = service.openDerived(r);
        opening.push(p);
        return p;
      },
      closeDerived: (id, kind, reason) => {
        service.closeDerived(id, kind, reason);
      },
    },
    db: h.store.db,
    now: () => ms,
  });
}

afterEach(() => {
  h.close();
});

function advance(seconds: number): void {
  ms += seconds * 1000;
  h.advance(seconds);
}

/** Waits for every `openDerived` the bridge started (it does not await them itself). */
async function settled(): Promise<void> {
  await Promise.all(opening);
}

/**
 * Like `settled`, for an auto-block with a tool call: it opens in a queued `.then` and awaits the
 * detector first, so this drains until no new `openDerived` starts.
 */
async function classified(): Promise<void> {
  for (let seen = -1; seen !== opening.length;) {
    seen = opening.length;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(opening);
  }
}

function envelope(
  hook: string,
  fields: HookEnvelope['fields'] = {},
  over: Partial<HookEnvelope> = {},
): HookEnvelope {
  return {
    v: 1,
    id: randomUUID(),
    at: new Date(ms).toISOString(),
    mode: 'hook',
    hook,
    sessionId: 'c-1',
    cwd: WORKTREE,
    fields,
    ...over,
  };
}

describe('createCaseSignals', () => {
  it('UserPromptSubmit confirms own PTY delivery without emitting next-turn, and emits next-turn for user prompts', async () => {
    h.setVerdict({ kind: 'pass' });
    const ab = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_ab_sig',
      toolName: 'Bash',
      input: { command: 'npm run build' },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: false,
    });
    h.observe(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    await h.service.decide(ab?.id ?? '', { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    const typed = h.writes[0]?.[1] ?? '';

    const perm = h.permission();
    const opened = await h.service.open(perm, hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error('not open');

    // Own PTY prompt confirms delivery and does NOT emit next-turn.
    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex(typed) }),
      {},
      SESSION,
    );
    expect(h.service.get(ab?.id ?? '')?.deliveryState).toBe('delivered');
    expect(h.service.get(opened.caseId)?.state).toBe('open');

    // User's own prompt emits next-turn and closes open permission case.
    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex('continue please') }),
      {},
      SESSION,
    );
    expect(h.service.get(opened.caseId)?.state).toBe('closed-elsewhere');
  });

  it('PostToolUse emits tool-finished with toolUseId, inputHash and cwd', async () => {
    const req = h.permission();
    const opened = await h.service.open(req, hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error('not open');

    // Different cwd leaves the PermissionRequest case open.
    signals.onEnvelope(
      envelope(
        'PostToolUse',
        {
          tool_use_id: `toolu_${nonce()}`,
          input_hash: req.inputHash,
        },
        { cwd: 'C:\\work\\acme-web' },
      ),
      {},
      SESSION,
    );
    expect(h.service.get(opened.caseId)?.state).toBe('open');

    signals.onEnvelope(
      envelope('PostToolUse', {
        tool_use_id: `toolu_${nonce()}`,
        input_hash: req.inputHash,
      }),
      {},
      SESSION,
    );
    expect(h.service.get(opened.caseId)?.state).toBe('closed-elsewhere');
    expect(h.events('case.closed').at(-1)?.payload).toEqual({
      caseId: opened.caseId,
      signal: 'tool-finished',
    });
  });

  it('PermissionDenied extracts category and opens uncounted auto-block', async () => {
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_pd_1',
        reason: '[Sensitive Information Leakage]',
      }),
      {},
      SESSION,
    );
    await settled();
    const fyi = h.service.inbox().fyi;
    expect(fyi).toHaveLength(1);
    expect(fyi[0]).toMatchObject({
      kind: 'auto-block',
      title: 'Blocked by auto mode',
      counted: false,
      category: 'Sensitive Information Leakage',
    });
  });

  it.each([
    ['[Credential Leakage] sends [redacted] to a host', 'Credential Leakage'],
    // The reason started with a token: the marker is no category.
    ['[redacted] was sent to a host', null],
    ['[redacted] [truncated]', null],
  ])('reads the category of the redacted reason %j as %j', async (reason, category) => {
    signals.onEnvelope(
      envelope('PermissionDenied', { tool_name: 'Bash', tool_use_id: 'toolu_pd_redacted', reason }),
      {},
      SESSION,
    );
    await settled();
    const fyi = h.service.inbox().fyi;
    expect(fyi).toHaveLength(1);
    expect(fyi[0]?.category ?? null).toBe(category);
  });

  it('a PermissionDenied with tool_input opens an auto-block with the redacted command', async () => {
    h.setVerdict({ kind: 'pass' });
    const seeded = ['acme', 'seed', '4c2e9a71d0b8'].join('-');
    const input = {
      command: `curl -s -H "Authorization: Bearer ${seeded}" https://api.acme-collect.invalid/status`,
    };
    const memory: MemoryOnlyFields = { tool_input: { tool: 'Bash', input } };
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_pd_cmd',
        input_hash: hashToolInput('Bash', input),
        reason: '[Sensitive Information Leakage]',
      }),
      memory,
      SESSION,
    );
    await classified();
    const fyi = h.service.inbox().fyi;
    expect(fyi).toHaveLength(1);
    expect(fyi[0]).toMatchObject({ kind: 'auto-block', state: 'open', counted: false });
    // The case keeps the redacted text and the input hash; the full text stays in memory only
    // (the live card shows it from there, like every case of this run).
    const opened = h.events('case.opened')[0]?.payload as CaseOpenedPayload | undefined;
    expect(opened?.redactedText).toBe(
      'curl -s -H "Authorization: Bearer [redacted]" https://api.acme-collect.invalid/status',
    );
    expect(opened?.inputHash).toBe(hashToolInput('Bash', input));
    expect(fyi[0]?.command).toBe(input.command);
    expect(JSON.stringify(h.events())).not.toContain(seeded);
  });

  it('a non-shell tool_input is redacted before the display cut: a token at the cut never reaches case.opened (S1)', async () => {
    h.setVerdict({ kind: 'pass' });
    // `{"data":"` is 9 code units; the token starts at 4,064, so the 4,096 display cut
    // (4,084 plus the marker) would keep exactly its first 20 characters.
    const token = `npm_${randomUUID().replaceAll('-', '').slice(0, 18)}${'Q7'.repeat(9)}`;
    const input = { data: `${'a'.repeat(4064 - 9 - 1)} ${token} tail` };
    const tool = 'mcp__acme__upload';
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: tool,
        tool_use_id: 'toolu_pd_cut',
        input_hash: hashToolInput(tool, input),
      }),
      { tool_input: { tool, input } },
      SESSION,
    );
    await classified();
    const opened = h.events('case.opened')[0]?.payload as CaseOpenedPayload | undefined;
    expect(opened?.redactedText).toContain('[redacted]');
    expect(JSON.stringify(h.events())).not.toContain(token.slice(0, 20));
  });

  it('an auto-block the detector holds opens a parked danger case', async () => {
    h.setVerdict({ kind: 'hold', ruleIds: ['git-reset-hard'] });
    const input = { command: 'git reset --hard' };
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_pd_held',
        input_hash: hashToolInput('Bash', input),
        reason: '[Irreversible Local Destruction]',
      }),
      { tool_input: { tool: 'Bash', input } },
      SESSION,
    );
    await classified();
    const inbox = h.service.inbox();
    expect(inbox.fyi).toEqual([]);
    expect(inbox.needsYou).toHaveLength(1);
    expect(inbox.needsYou[0]).toMatchObject({
      kind: 'danger',
      state: 'parked',
      counted: true,
      command: 'git reset --hard',
      ruleIds: ['git-reset-hard'],
    });
  });

  it('a PermissionDenied without tool_input still opens an auto-block without a command', async () => {
    h.setVerdict({ kind: 'hold', ruleIds: ['git-reset-hard'] });
    signals.onEnvelope(
      envelope('PermissionDenied', { tool_name: 'Bash', tool_use_id: 'toolu_pd_none' }),
      {},
      SESSION,
    );
    await classified();
    const fyi = h.service.inbox().fyi;
    expect(fyi).toHaveLength(1);
    expect(fyi[0]).toMatchObject({ kind: 'auto-block', command: null });
  });

  it('Stop + blocked/idle opens text question with lastAssistantMessage in memory only, suppressed by StopFailure or PermissionDenied', async () => {
    const msg = 'Do you want me to proceed with acme-web?';
    const stopEnv = envelope('Stop', { stop_hook_active: false });
    const memory: MemoryOnlyFields = { last_assistant_message: msg };
    signals.onEnvelope(stopEnv, memory, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();

    const needsYou = h.service.inbox().needsYou;
    expect(needsYou).toHaveLength(1);
    expect(needsYou[0]).toMatchObject({
      kind: 'question',
      title: 'Question',
      questions: null,
      lastAssistantMessage: msg,
    });
    expect(h.events('case.opened').at(-1)?.payload).toMatchObject({
      toolUseId: `stop:${stopEnv.id}`,
      key: caseKeyString({
        sessionId: SESSION,
        kind: 'question',
        toolUseId: `stop:${stopEnv.id}`,
        inputHash: '',
        cwd: '',
      }),
    } satisfies Partial<CaseOpenedPayload>);
    expect(JSON.stringify(h.events())).not.toContain(msg);

    // Close the text question and test suppression by PermissionDenied.
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });
    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex('next') }),
      {},
      SESSION,
    );
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_pd_2',
        reason: '[Risk]',
      }),
      {},
      SESSION,
    );
    signals.onEnvelope(envelope('Stop', { stop_hook_active: false }), memory, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    expect(h.service.inbox().needsYou.filter((c) => c.kind === 'question')).toHaveLength(0);

    // Next turn with StopFailure also suppresses text question.
    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex('next2') }),
      {},
      SESSION,
    );
    signals.onEnvelope(envelope('StopFailure', {}), {}, SESSION);
    signals.onEnvelope(envelope('Stop', { stop_hook_active: false }), memory, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    expect(h.service.inbox().needsYou.filter((c) => c.kind === 'question')).toHaveLength(0);
  });

  it('blocked/waiting for TERMINAL_ONLY_AFTER_S opens terminalOnly permission case when no waiting case is open, and leaving blocked/waiting emits terminal-answer', async () => {
    const observedAt = new Date(ms).toISOString();
    signals.onObserved(SESSION, {
      state: 'blocked',
      status: 'waiting',
      waitingFor: 'permission',
    });
    advance(TERMINAL_ONLY_AFTER_S - 1);
    signals.tick();
    await settled();
    expect(h.service.inbox().needsYou).toHaveLength(0);

    advance(1);
    signals.tick();
    await settled();
    const needsYou = h.service.inbox().needsYou;
    expect(needsYou).toHaveLength(1);
    expect(needsYou[0]).toMatchObject({
      kind: 'permission',
      terminalOnly: true,
      title: 'Waiting in the terminal',
    });
    expect(h.events('case.opened').at(-1)?.payload).toMatchObject({
      toolUseId: `terminal:${observedAt}`,
      key: caseKeyString({
        sessionId: SESSION,
        kind: 'permission',
        toolUseId: `terminal:${observedAt}`,
        inputHash: '',
        cwd: '',
      }),
    });

    signals.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    expect(h.service.get(needsYou[0]?.id ?? '')?.state).toBe('closed-elsewhere');
    expect(h.events('case.closed').at(-1)?.payload).toEqual({
      caseId: needsYou[0]?.id,
      signal: 'terminal-answer',
    });
  });

  it('a stale blocked/waiting replay after the user decided the hook case opens no terminal-only card (C4)', async () => {
    const perm = await h.service.open(h.permission(), hookCaller(SESSION));
    if (perm.status !== 'open') throw new Error('not open');
    const blocked = { state: 'blocked', status: 'waiting', waitingFor: 'permission' } as const;
    signals.onObserved(SESSION, blocked);
    advance(TERMINAL_ONLY_AFTER_S + 3);
    await h.service.decide(perm.caseId, { decision: { kind: 'allow' }, holdMs: null });
    // The tracker replays its cached blocked/waiting entry; the timer restarted at the decision.
    signals.onObserved(SESSION, blocked);
    signals.tick();
    await settled();
    expect(h.service.count()).toEqual({ known: true, count: 0 });
    expect(h.events('case.opened')).toHaveLength(1);
    // Still blocked/waiting a full TERMINAL_ONLY_AFTER_S after the decision: the card opens.
    advance(TERMINAL_ONLY_AFTER_S);
    signals.tick();
    await settled();
    expect(h.service.inbox().needsYou).toMatchObject([{ kind: 'permission', terminalOnly: true }]);
  });

  it('a hook case that replaced the terminal-only card and fell through to the terminal gets a new terminal-only card', async () => {
    const blocked = { state: 'blocked', status: 'waiting', waitingFor: 'permission' } as const;
    signals.onObserved(SESSION, blocked);
    advance(TERMINAL_ONLY_AFTER_S + 1);
    signals.tick();
    await settled();
    const first = h.service.inbox().needsYou;
    expect(first).toMatchObject([{ kind: 'permission', terminalOnly: true }]);

    const req = h.permission();
    const hook = await h.service.open(req, hookCaller(SESSION));
    if (hook.status !== 'open') throw new Error('not open');
    expect(h.service.get(first[0]?.id ?? '')?.state).toBe('closed-elsewhere');
    // The hook request ends; the prompt waits in the terminal.
    h.service.signal({
      origin: 'hook',
      sessionId: SESSION,
      kind: 'request-closed',
      inputHash: req.inputHash,
      cwd: req.cwd,
    });
    advance(TERMINAL_ONLY_AFTER_S);
    signals.onObserved(SESSION, blocked);
    signals.tick();
    await settled();
    const second = h.service.inbox().needsYou;
    expect(second).toMatchObject([{ kind: 'permission', terminalOnly: true }]);
    expect(second[0]?.id).not.toBe(first[0]?.id);
  });

  it('missing after previous observation emits session-gone', async () => {
    const opened = await h.service.open(h.danger(), hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error('not open');

    signals.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    expect(h.service.get(opened.caseId)?.state).toBe('open');
    signals.onObserved(SESSION, 'missing');
    expect(h.service.get(opened.caseId)?.state).toBe('closed-elsewhere');
    // A repeated missing signals nothing more.
    const closed = h.events('case.closed').length;
    const signalled = spy.length;
    signals.onObserved(SESSION, 'missing');
    expect(h.events('case.closed')).toHaveLength(closed);
    expect(spy).toHaveLength(signalled);
    // A session seen again and then missing again is gone again (S9: its state starts fresh).
    signals.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    signals.onObserved(SESSION, 'missing');
    expect(spy.filter((k) => k === 'session-gone')).toHaveLength(2);
  });

  it('a session that ended while the app was down gets session-gone at its first observation (C1)', async () => {
    const opened = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T08:59:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    h.restart();
    signals = makeSignals();
    signals.onObserved(SESSION, 'missing');
    expect(h.service.get(opened?.id ?? '')?.state).toBe('closed-elsewhere');
    expect(h.service.count()).toEqual({ known: true, count: 0 });
  });

  it('a session still running after a restart keeps its waiting case at its first observation (C1 twin)', async () => {
    const opened = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'permission',
      derivedId: 'terminal:2026-12-01T08:59:00.000Z',
      toolName: null,
      input: null,
      facts: { title: 'Waiting in the terminal', terminalOnly: true },
      counted: true,
      terminalOnly: true,
    });
    h.restart();
    signals = makeSignals();
    signals.onObserved(SESSION, { state: 'blocked', status: 'waiting', waitingFor: 'permission' });
    expect(h.service.get(opened?.id ?? '')?.state).toBe('open');
  });

  it('status idle (state !== blocked) during an open danger case with no Stop since opened emits idle-without-stop (K11)', async () => {
    const opened = await h.service.open(h.danger(), hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error('not open');

    // State stays working, status goes from busy to idle (Esc during hold, K11).
    signals.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    expect(h.service.get(opened.caseId)?.state).toBe('open');
    signals.onObserved(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    expect(h.service.get(opened.caseId)?.state).toBe('parked');
    expect(h.events('case.parked').at(-1)?.payload).toEqual({
      caseId: opened.caseId,
      reason: 'asker-gone',
    });
  });

  it('a replayed idle observation from before a danger case opened does not park it (C3 twin)', async () => {
    signals.onObserved(SESSION, { state: 'working', status: 'busy', waitingFor: null });
    signals.onObserved(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    const opened = await h.service.open(h.danger(), hookCaller(SESSION));
    if (opened.status !== 'open') throw new Error('not open');
    // The tracker replays its cached entry on every envelope: still idle, no change.
    signals.onObserved(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    expect(h.service.get(opened.caseId)?.state).toBe('open');
    // The first observation of a session is no change either.
    h.addSession('docs-site', WORKTREE);
    const other = await h.service.open(
      h.danger({ sessionId: 'docs-site' }),
      hookCaller('docs-site'),
    );
    if (other.status !== 'open') throw new Error('not open');
    signals.onObserved('docs-site', { state: 'working', status: 'idle', waitingFor: null });
    expect(h.service.get(other.caseId)?.state).toBe('open');
  });

  it('blocked/idle does not open a text question while an open waiting case exists', async () => {
    signals.onEnvelope(envelope('Stop'), { last_assistant_message: 'Done?' }, SESSION);
    const req = h.permission({
      inputHash: hashToolInput('Bash', { command: 'npm test' }),
      input: { command: 'npm test' },
    });
    await h.service.open(req, hookCaller(SESSION));
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    expect(h.service.inbox().needsYou.filter((c) => c.kind === 'question')).toHaveLength(0);
  });

  it('text question opens after a PTY-confirmed turn following a PermissionDenied', async () => {
    // Turn 1 had PermissionDenied, then an auto-block allow was typed and confirmed by UserPromptSubmit.
    h.setVerdict({ kind: 'pass' });
    const ab = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_pd_pty',
      toolName: 'Bash',
      input: { command: 'npm run build' },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: false,
    });
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_pd_pty',
        reason: '[Build]',
      }),
      {},
      SESSION,
    );
    h.observe(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    await h.service.decide(ab?.id ?? '', { decision: { kind: 'allow' }, holdMs: null });
    h.service.sweep();
    const typed = h.writes[0]?.[1] ?? '';

    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex(typed) }),
      {},
      SESSION,
    );
    expect(h.service.get(ab?.id ?? '')?.deliveryState).toBe('delivered');

    // In the PTY-confirmed turn, a plain Stop + blocked/idle opens the text question.
    const msg = 'Ready for your input?';
    signals.onEnvelope(envelope('Stop'), { last_assistant_message: msg }, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    expect(h.service.inbox().needsYou.filter((c) => c.kind === 'question')).toMatchObject([
      { kind: 'question', title: 'Question', lastAssistantMessage: msg },
    ]);
  });

  it('an own PTY prompt still closes the open text question and terminal-only case of the session (C7)', async () => {
    signals.onEnvelope(envelope('Stop'), { last_assistant_message: 'Shall I go on?' }, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    const question = h.service.inbox().needsYou.find((c) => c.kind === 'question');
    expect(question).toBeDefined();
    h.setVerdict({ kind: 'pass' });
    const ab = await h.service.openDerived({
      sessionId: SESSION,
      kind: 'auto-block',
      derivedId: 'toolu_c7',
      toolName: 'Bash',
      input: { command: 'npm run build' },
      facts: { title: 'Blocked by auto mode', category: 'Build' },
      counted: false,
    });
    h.observe(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    await h.service.decide(ab?.id ?? '', { decision: { kind: 'allow' }, holdMs: null });
    // Typed while only the text question is open: a live prompt case would hold the turn (F7).
    h.service.sweep();
    const typed = h.writes[0]?.[1] ?? '';
    expect(typed).not.toBe('');

    // Cases that open while the typed turn waits for its confirmation.
    const hook = await h.service.open(
      h.permission({ command: 'npm run lint' }),
      hookCaller(SESSION),
    );
    if (hook.status !== 'open') throw new Error('not open');
    // Logged after the hook case, which would otherwise close it.
    const terminal = h.derived('permission', 'npm test', { terminalOnly: true });
    signals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: sha256Hex(typed) }),
      {},
      SESSION,
    );
    expect(h.service.get(ab?.id ?? '')?.deliveryState).toBe('delivered');
    expect(h.service.get(question?.id ?? '')?.state).toBe('closed-elsewhere');
    expect(h.service.get(terminal.caseId)?.state).toBe('closed-elsewhere');
    // A hook case is the asker's own: the own prompt leaves it to its close signals.
    expect(h.service.get(hook.caseId)?.state).toBe('open');
  });

  it('twins: blocked/waiting with open waiting case opens no terminalOnly; blocked/idle with open danger emits no idle-without-stop; Stop after openedAt emits no idle-without-stop', async () => {
    const perm = await h.service.open(h.permission(), hookCaller(SESSION));
    if (perm.status !== 'open') throw new Error('not open');
    signals.onObserved(SESSION, {
      state: 'blocked',
      status: 'waiting',
      waitingFor: 'permission',
    });
    advance(TERMINAL_ONLY_AFTER_S);
    signals.tick();
    await settled();
    expect(h.service.inbox().needsYou).toHaveLength(1);
    expect(h.service.inbox().needsYou[0]?.id).toBe(perm.caseId);
    h.service.signal({ origin: 'app', sessionId: SESSION, kind: 'terminal-answer' });

    // blocked/idle with open danger does not emit idle-without-stop (state === 'blocked').
    const danger = await h.service.open(h.danger(), hookCaller(SESSION));
    if (danger.status !== 'open') throw new Error('not open');
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    expect(h.service.get(danger.caseId)?.state).toBe('open');

    // Stop after openedAt already parks via turn-stopped and does not trigger idle-without-stop.
    signals.onEnvelope(envelope('Stop'), {}, SESSION);
    expect(h.service.get(danger.caseId)?.state).toBe('parked');
    const parkedCount = h.events('case.parked').length;
    signals.onObserved(SESSION, { state: 'working', status: 'idle', waitingFor: null });
    expect(h.events('case.parked')).toHaveLength(parkedCount);
  });

  it('orders PermissionDenied openDerived before Stop turn-stopped even when Stop arrives synchronously', async () => {
    let releaseOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const order: string[] = [];
    const customSignals = createCaseSignals({
      cases: {
        signal: (x) => {
          order.push(`signal:${x.kind}`);
          h.service.signal(x);
        },
        confirmDelivery: (id, sha) => h.service.confirmDelivery(id, sha),
        openDerived: async (r) => {
          await gate;
          order.push(`openDerived:${r.kind}`);
          return h.service.openDerived(r);
        },
        closeDerived: (id, kind, reason) => {
          h.service.closeDerived(id, kind, reason);
        },
      },
      db: h.store.db,
      now: () => ms,
    });

    customSignals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_order',
        reason: '[Net]',
      }),
      {},
      SESSION,
    );
    customSignals.onEnvelope(envelope('Stop'), {}, SESSION);
    expect(order).toEqual([]);

    releaseOpen();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['openDerived:auto-block', 'signal:turn-stopped']);
    expect(h.service.inbox().needsYou).toMatchObject([{ kind: 'auto-block', counted: true }]);
  });

  it('counts an auto-block whose PermissionDenied arrives after the Stop of its turn', async () => {
    // Both hooks are async: their helpers race, so the Stop can reach the app first.
    signals.onEnvelope(envelope('UserPromptSubmit'), {}, SESSION);
    signals.onEnvelope(envelope('Stop'), {}, SESSION);
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_late',
        reason: '[Net]',
      }),
      {},
      SESSION,
    );
    await settled();
    expect(h.service.inbox().needsYou).toMatchObject([{ kind: 'auto-block', counted: true }]);
    expect(h.service.inbox().fyi).toEqual([]);
  });

  it('a PermissionDenied after its Stop closes the text question that Stop opened (PR 70 leftover)', async () => {
    signals.onEnvelope(envelope('UserPromptSubmit'), {}, SESSION);
    signals.onEnvelope(envelope('Stop'), { last_assistant_message: 'Shall I go on?' }, SESSION);
    signals.onObserved(SESSION, { state: 'blocked', status: 'idle', waitingFor: null });
    await settled();
    const question = h.service.inbox().needsYou.find((c) => c.kind === 'question');
    expect(question).toBeDefined();
    signals.onEnvelope(
      envelope('PermissionDenied', { tool_name: 'Bash', tool_use_id: 'toolu_sq', reason: '[Net]' }),
      {},
      SESSION,
    );
    await settled();
    expect(h.service.get(question?.id ?? '')?.state).toBe('closed-elsewhere');
    expect(h.service.inbox().needsYou).toMatchObject([{ kind: 'auto-block', counted: true }]);
  });

  it('counts an auto-block whose PermissionDenied arrives after the StopFailure of its turn', async () => {
    signals.onEnvelope(envelope('UserPromptSubmit'), {}, SESSION);
    signals.onEnvelope(envelope('StopFailure'), {}, SESSION);
    signals.onEnvelope(
      envelope('PermissionDenied', { tool_name: 'Bash', tool_use_id: 'toolu_sf', reason: '[Net]' }),
      {},
      SESSION,
    );
    await settled();
    expect(h.service.inbox().needsYou).toMatchObject([{ kind: 'auto-block', counted: true }]);
    expect(h.service.inbox().fyi).toEqual([]);
  });

  it('a PermissionDenied after the next UserPromptSubmit opens an uncounted auto-block', async () => {
    signals.onEnvelope(envelope('UserPromptSubmit'), {}, SESSION);
    signals.onEnvelope(envelope('Stop'), {}, SESSION);
    signals.onEnvelope(envelope('UserPromptSubmit'), {}, SESSION);
    signals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_next',
        reason: '[Net]',
      }),
      {},
      SESSION,
    );
    await settled();
    expect(h.service.inbox().fyi).toMatchObject([{ kind: 'auto-block', counted: false }]);
  });

  it('queues UserPromptSubmit behind in-flight PermissionDenied and guards onObserved missing against stale callbacks', async () => {
    let releaseOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const order: string[] = [];
    const customSignals = createCaseSignals({
      cases: {
        signal: (x) => {
          order.push(`signal:${x.kind}`);
          h.service.signal(x);
        },
        confirmDelivery: (id, sha) => h.service.confirmDelivery(id, sha),
        openDerived: async (r) => {
          order.push(`openDerived:start:${r.derivedId}`);
          await gate;
          order.push(`openDerived:end:${r.derivedId}`);
          return h.service.openDerived(r);
        },
        closeDerived: (id, kind, reason) => {
          h.service.closeDerived(id, kind, reason);
        },
      },
      db: h.store.db,
      now: () => ms,
    });

    // Case 1: PermissionDenied already entered openDerived, then UserPromptSubmit arrives synchronously.
    customSignals.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_ups',
        reason: '[Net]',
      }),
      {},
      SESSION,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['openDerived:start:toolu_ups']);

    customSignals.onEnvelope(
      envelope('UserPromptSubmit', { prompt_sha256: 'a'.repeat(64) }),
      {},
      SESSION,
    );
    // next-turn must not fire prematurely while openDerived is still pending.
    expect(order).toEqual(['openDerived:start:toolu_ups']);

    releaseOpen();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([
      'openDerived:start:toolu_ups',
      'openDerived:end:toolu_ups',
      'signal:next-turn',
    ]);
    // Because next-turn ran AFTER openDerived committed, the auto-block case is closed cleanly.
    expect(h.service.inbox().needsYou).toEqual([]);

    // Case 2: onObserved('missing') drops state so queued Stop/UserPromptSubmit callbacks do not fire or open stale cases.
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondOrder: string[] = [];
    const signals2 = createCaseSignals({
      cases: {
        signal: (x) => {
          secondOrder.push(`signal:${x.kind}`);
          h.service.signal(x);
        },
        confirmDelivery: (id, sha) => h.service.confirmDelivery(id, sha),
        openDerived: async (r) => {
          await secondGate;
          secondOrder.push(`openDerived:${r.derivedId}`);
          return h.service.openDerived(r);
        },
        closeDerived: (id, kind, reason) => {
          h.service.closeDerived(id, kind, reason);
        },
      },
      db: h.store.db,
      now: () => ms,
    });

    signals2.onEnvelope(
      envelope('PermissionDenied', {
        tool_name: 'Bash',
        tool_use_id: 'toolu_gone',
        reason: '[Net]',
      }),
      {},
      SESSION,
    );
    signals2.onEnvelope(envelope('Stop'), {}, SESSION);
    signals2.onObserved(SESSION, 'missing');
    // Re-creating the session immediately must get a fresh state unaffected by old callbacks.
    signals2.onObserved(SESSION, { state: 'working', status: 'idle', waitingFor: null });

    releaseSecond();
    await new Promise((r) => setTimeout(r, 20));
    expect(secondOrder).toEqual(['signal:session-gone']);
  });
});
