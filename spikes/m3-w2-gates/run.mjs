// The spike tests. Usage: node run.mjs <t1|t2|t3t5a|t4a|t4b|t5b|t6>
// Each test starts its own background session(s), so tests can run in parallel.
// Results (scrubbed: no home path, session ids as <session>) go to logs/result-<test>.json.
import { join } from 'node:path';
import {
  attach,
  claude,
  hooksOf,
  log,
  mark,
  paths,
  scrub,
  sleep,
  startBg,
  stopAndRemove,
  timeline,
  waitHook,
  writeJson,
} from './lib.mjs';

const test = process.argv[2];
const res = { test, notes: [] };
const pick = (h, keys) =>
  Object.fromEntries(keys.filter((k) => k in h.input).map((k) => [k, h.input[k]]));
const keysOf = (h) => Object.keys(h.input);
const stopOf = (id, since = 0, pred = () => true) =>
  waitHook(id, (r) => r.event === 'Stop' && pred(r), { since });
const dump = (id, label = 'session') => {
  res[label] = {
    timeline: timeline(id),
    keys: Object.fromEntries(hooksOf(id).map((h) => [h.event, keysOf(h)])),
  };
};
const save = () => {
  writeJson(join(paths.logs, `result-${test}.json`), JSON.parse(scrub(JSON.stringify(res))));
  console.log(scrub(JSON.stringify(res, null, 1)));
};

const GATE_PROMPT =
  'Run exactly this shell command with the Bash tool: node -e "console.log(\'gate spec docs/x.md\')" Then tell me in one line what happened.';

const tests = {
  async t1() {
    const id = startBg('log', 'Run the acme status check with the arguments "blue fox".');
    await stopOf(id);
    await sleep(1500);
    dump(id);
    res.toolHooks = hooksOf(id)
      .filter((h) => /ToolUse|PermissionRequest|PostToolBatch/.test(h.event))
      .map((h) => ({ event: h.event, ...pick(h, ['tool_name', 'tool_input', 'tool_response']) }));
    res.userPromptSubmit = hooksOf(id)
      .filter((h) => h.event === 'UserPromptSubmit')
      .map((h) => pick(h, ['prompt']));
    res.last = hooksOf(id)
      .filter((h) => h.event === 'Stop')
      .map((h) => h.input.last_assistant_message);
    stopAndRemove(id);
  },

  async t2() {
    const id = startBg('log');
    const pty = attach(id, 't2');
    res.promptBox = await pty.waitScreen(/❯/, 30_000);
    await sleep(2000);
    const at = await pty.send('/acme-skill red cat');
    await stopOf(id, at);
    await sleep(1500);
    pty.snap('after');
    dump(id);
    res.expansion = hooksOf(id)
      .filter((h) => h.event === 'UserPromptExpansion')
      .map((h) => ({ dtMs: h.t - at, ...h.input }));
    res.submit = hooksOf(id)
      .filter((h) => h.event === 'UserPromptSubmit')
      .map((h) => ({ dtMs: h.t - at, prompt: h.input.prompt }));
    res.toolHooks = hooksOf(id)
      .filter((h) => /ToolUse/.test(h.event))
      .map((h) => ({ event: h.event, ...pick(h, ['tool_name', 'tool_input']) }));
    res.last = hooksOf(id)
      .filter((h) => h.event === 'Stop')
      .map((h) => h.input.last_assistant_message);
    await pty.close();
    stopAndRemove(id);
  },

  async t3t5a() {
    const id = startBg(
      'log',
      'Ask me which colour I want, red or blue, in plain text. Do not use any tool. Then stop and wait.',
    );
    const pty = attach(id, 't3t5a');
    const stop = await stopOf(id);
    res.stop1 = stop && {
      keys: keysOf(stop),
      ...pick(stop, ['last_assistant_message', 'stop_hook_active', 'background_tasks']),
    };
    const idle = await waitHook(id, (r) => r.event === 'Notification', {
      since: stop?.t ?? 0,
      timeoutMs: 80_000,
    });
    res.notification = idle && {
      afterStopMs: idle.t - stop.t,
      keys: keysOf(idle),
      ...pick(idle, ['notification_type', 'message']),
    };
    pty.snap('before-answer');
    // T5a: the answer as the next typed turn.
    const at = await pty.send('blue');
    const ups = await waitHook(id, (r) => r.event === 'UserPromptSubmit', {
      since: at - 50,
      timeoutMs: 30_000,
    });
    res.answer = ups && { enterToUserPromptSubmitMs: ups.t - at, prompt: ups.input.prompt };
    const stop2 = await stopOf(id, at);
    res.answerStop = stop2?.input.last_assistant_message;
    await sleep(2000);
    // A typed text that starts with "/" but is no command.
    const at2 = await pty.send('/blue');
    await sleep(15_000);
    pty.snap('after-slash');
    res.slash = hooksOf(id)
      .filter((h) => h.t >= at2 - 50)
      .map((h) => ({
        event: h.event,
        dtMs: h.t - at2,
        ...pick(h, ['prompt', 'command_name', 'expansion_type']),
      }));
    res.slashScreen = pty
      .text()
      .split('\n')
      .filter((l) => /blue|Unknown|command/i.test(l))
      .slice(-5);
    dump(id);
    await pty.close();
    stopAndRemove(id);
  },

  async t4a() {
    const id = startBg('gate-allow', GATE_PROMPT);
    await stopOf(id);
    await sleep(1500);
    dump(id);
    res.toolHooks = hooksOf(id)
      .filter((h) => /ToolUse|Permission/.test(h.event))
      .map((h) => ({
        event: h.event,
        out: h.out,
        ...pick(h, ['tool_name', 'tool_input', 'tool_response']),
      }));
    res.last = hooksOf(id)
      .filter((h) => h.event === 'Stop')
      .map((h) => h.input.last_assistant_message);
    stopAndRemove(id);
  },

  async t4b() {
    const id = startBg('gate-deny', GATE_PROMPT);
    const stop = await stopOf(id);
    // Watch 20 s more: does Claude start another turn or tool call on its own?
    await sleep(20_000);
    dump(id);
    res.toolHooks = hooksOf(id)
      .filter((h) => /ToolUse|Permission/.test(h.event))
      .map((h) => ({
        event: h.event,
        out: h.out,
        ...pick(h, ['tool_name', 'tool_input', 'tool_response', 'error']),
      }));
    res.last = hooksOf(id)
      .filter((h) => h.event === 'Stop')
      .map((h) => h.input.last_assistant_message);
    res.eventsAfterStop = hooksOf(id)
      .filter((h) => h.t > (stop?.t ?? 0))
      .map((h) => h.event);
    stopAndRemove(id);
  },

  async t5b() {
    const created = [];
    // `--resume` takes the full session id; a short `--bg` id opens the resume picker (run 1).
    const full = (id) => hooksOf(id)[0]?.sid ?? id;
    const resume = (id, text) => {
      const r = claude([
        '--bg',
        '--resume',
        full(id),
        '--settings',
        join(paths.settings, 'log.json'),
        '--model',
        'haiku',
        '--effort',
        'low',
        '--permission-mode',
        'manual',
        text,
      ]);
      const newId = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(r.out)?.[1];
      if (newId && newId !== id) {
        created.push(newId);
        log(paths.started, { id: newId, via: 'resume', of: id });
      }
      mark(id, 'resume', { text, status: r.status, newId });
      return {
        status: r.status,
        ms: r.t1 - r.t0,
        newId,
        sameId: newId === id,
        out: scrub(r.out).trim().slice(0, 400),
        t0: r.t0,
      };
    };
    // (1) Idle session (turn ended, process still running).
    const a = startBg('log', 'Reply with the single word ONE.');
    const s1 = await stopOf(a);
    await sleep(2000);
    const r1 = resume(a, 'Reply with the single word TWO.');
    const target1 = r1.newId ?? a;
    const u1 = await waitHook(target1, (r) => r.event === 'UserPromptSubmit', {
      since: r1.t0 - 50,
      timeoutMs: 30_000,
    });
    const st1 = await stopOf(target1, r1.t0);
    res.idleRunning = {
      ...r1,
      firstStopBeforeResume: !!s1,
      upsDelayMs: u1 && u1.t - r1.t0,
      prompt: u1?.input.prompt,
      last: st1?.input.last_assistant_message,
    };
    // (2) A text starting with "/" sent the same way.
    await sleep(2000);
    const r2 = resume(target1, '/acme-skill green');
    const target2 = r2.newId ?? target1;
    const st2 = await stopOf(target2, r2.t0);
    res.slashText = {
      ...r2,
      events: hooksOf(target2)
        .filter((h) => h.t >= r2.t0 - 50)
        .map((h) => ({
          event: h.event,
          ...pick(h, ['prompt', 'command_name', 'expansion_type', 'tool_name']),
        })),
      last: st2?.input.last_assistant_message,
    };
    // (3) After `claude stop` (process ended).
    claude(['stop', target2]);
    await sleep(2000);
    const r3 = resume(target2, 'Reply with the single word THREE.');
    const target3 = r3.newId ?? target2;
    const st3 = await stopOf(target3, r3.t0);
    res.afterStop = { ...r3, last: st3?.input.last_assistant_message };
    // (4) A session waiting at a permission prompt.
    const b = startBg(
      'log',
      'Run exactly this shell command with the Bash tool: node -e "console.log(41+1)"',
    );
    const pr = await waitHook(b, (r) => r.event === 'PermissionRequest', { timeoutMs: 60_000 });
    await sleep(1000);
    const r4 = resume(b, 'Reply with the single word FOUR.');
    const target4 = r4.newId ?? b;
    await sleep(20_000);
    res.waitingAtPrompt = {
      ...r4,
      permissionRequestSeen: !!pr,
      events: hooksOf(target4)
        .filter((h) => h.t >= r4.t0 - 50)
        .map((h) => ({ event: h.event, ...pick(h, ['prompt', 'tool_name']) })),
      originalEventsAfter:
        target4 === b
          ? 'same session'
          : hooksOf(b)
              .filter((h) => h.t >= r4.t0 - 50)
              .map((h) => h.event),
    };
    for (const id of new Set([a, target1, target2, target3, b, target4, ...created]))
      stopAndRemove(id);
  },

  // T5b follow-up: `claude stop`, then `--bg --resume <full id> "text"` with no other flags.
  async t5c() {
    const a = startBg('log', 'Remember the word ORCA. Reply with the single word OK.');
    await stopOf(a);
    const full = hooksOf(a)[0]?.sid;
    const s = claude(['stop', a]);
    await sleep(2000);
    const r = claude(['--bg', '--resume', full, 'Which word did I ask you to remember? One word.']);
    const newId = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(r.out)?.[1];
    if (newId && newId !== a) log(paths.started, { id: newId, via: 'resume', of: a });
    const ups = await waitHook(newId ?? a, (x) => x.event === 'UserPromptSubmit', {
      since: r.t0 - 50,
      timeoutMs: 60_000,
    });
    const st = await stopOf(newId ?? a, r.t0);
    res.resumeAfterStop = {
      stopStatus: s.status,
      status: r.status,
      ms: r.t1 - r.t0,
      newId,
      sameId: newId === a,
      out: scrub(r.out).trim().slice(0, 400),
      upsDelayMs: ups && ups.t - r.t0,
      sessionStartSource: hooksOf(newId ?? a)
        .filter((h) => h.event === 'SessionStart')
        .map((h) => h.input.source),
      last: st?.input.last_assistant_message,
    };
    stopAndRemove(newId ?? a);
    if (newId && newId !== a) stopAndRemove(a);
  },

  async t6() {
    const id = startBg('stop-once', 'Reply with the single word READY.');
    const second = await stopOf(id, 0, (r) => r.input.stop_hook_active === true);
    await sleep(1500);
    dump(id);
    res.stops = hooksOf(id)
      .filter((h) => h.event === 'Stop')
      .map((h) => ({ out: h.out, ...pick(h, ['stop_hook_active', 'last_assistant_message']) }));
    res.secondStopSeen = !!second;
    stopAndRemove(id);
  },
};

if (!tests[test]) {
  console.error(`unknown test ${test}`);
  process.exit(1);
}
try {
  await tests[test]();
} catch (e) {
  res.error = scrub(e.stack ?? e);
}
save();
process.exit(0);
