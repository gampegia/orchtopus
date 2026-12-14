// One fake background session. Started detached by `cli.mjs --bg`; it owns
// its session file, plays the scenario, runs the command hooks from the
// settings file like Claude Code does, and serves attach clients on a pipe.
//
// Pipe protocol (JSON lines): worker → client {t:'out',d} and {t:'takeover'};
// client → worker {t:'attach'} (first message of an attach client),
// {t:'in',line} and {t:'stop'} (a control connection from `cli.mjs stop`).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { formatFixture, loadFixture } from './fixtures.mjs';
import {
  FAKE_VERSION,
  gateFile,
  hookOutFile,
  logFile,
  pipeName,
  ranFile,
  writeSession,
} from './store.mjs';

const [home, encoded] = process.argv.slice(2);
const init = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
const { options } = init;
const log = logFile(home, init.id);

const record = {
  id: init.id,
  sessionId: init.sessionId,
  cwd: init.cwd,
  kind: 'background',
  startedAt: new Date().toISOString(),
  name: init.name,
  state: init.prompt ? 'working' : 'blocked',
  status: init.prompt ? 'busy' : undefined,
  waitingFor: null,
  pid: process.pid,
  options,
};

let client = null;
let scenarioPlayed = init.scenarioPlayed;
let queue = Promise.resolve();
let toolSeq = 0;
let stopping = false;
const activeChildren = new Set();
const stopWaiters = new Set();

function requestStop() {
  if (stopping) return;
  stopping = true;
  for (const child of activeChildren) {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  }
  for (const wake of stopWaiters) wake();
  stopWaiters.clear();
}

function save() {
  writeSession(home, record);
}

function setState(state, status, waitingFor = null) {
  record.state = state;
  record.status = status ?? undefined;
  record.waitingFor = waitingFor;
  save();
}

function emit(text) {
  fs.appendFileSync(log, text);
  client?.write(`${JSON.stringify({ t: 'out', d: text })}\n`);
}

function debugLog(line) {
  if (!options.debugFile) return;
  fs.mkdirSync(path.dirname(options.debugFile), { recursive: true });
  fs.appendFileSync(options.debugFile, `${new Date().toISOString()} [DEBUG] ${line}\n`);
}

function pluginChainIds() {
  const dirs = Array.isArray(options.pluginDirs) ? options.pluginDirs : [];
  const ids = [];
  for (const dir of dirs) {
    let name = null;
    try {
      const meta = JSON.parse(
        fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'),
      );
      if (typeof meta?.name === 'string' && meta.name !== '') name = meta.name;
    } catch {
      // Missing plugin.json: fall back to the directory name.
    }
    ids.push(`${name ?? path.basename(dir)}@inline`);
  }
  return ids.length > 0 ? ids : ['orchtopus-guard@inline'];
}

function fail(error) {
  try {
    fs.appendFileSync(log, `\r\nfake worker error: ${error?.stack ?? error}\r\n`);
    setState('failed', undefined);
  } finally {
    process.exit(1);
  }
}
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

function readSettings() {
  if (!options.settings) return {};
  try {
    return JSON.parse(fs.readFileSync(options.settings, 'utf8'));
  } catch {
    return {};
  }
}

function permissionMode() {
  return !options.permissionMode || options.permissionMode === 'manual'
    ? 'default'
    : options.permissionMode;
}

const MATCH_FIELD = {
  PreToolUse: 'tool_name',
  PostToolUse: 'tool_name',
  PermissionRequest: 'tool_name',
  SessionStart: 'source',
  SessionEnd: 'reason',
  Notification: 'notification_type',
};

/** Like Claude Code: events without a match field ignore the matcher. */
function matches(event, matcher, value) {
  if (MATCH_FIELD[event] === undefined) return true;
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(value ?? '');
  } catch {
    return matcher === value;
  }
}

/** The string values of the settings file's `env`; Claude Code applies them to hooks (EV-I17). */
function settingsEnv() {
  const env = readSettings().env;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === 'string'));
}

function recordHookOut(stdout) {
  const trimmed = stdout.replace(/^\uFEFF/, '').trim();
  if (trimmed === '') return;
  let line;
  try {
    line = JSON.stringify(JSON.parse(trimmed));
  } catch {
    line = JSON.stringify({ stdout: trimmed });
  }
  fs.appendFileSync(hookOutFile(home, record.id), `${line}\n`);
}

/** Runs one command hook: exec form when `args` is given, else through a shell. */
function runCommand(hook, input, hookOpts = {}) {
  return new Promise((resolve) => {
    const opts = {
      cwd: record.cwd,
      env: { ...process.env, ...settingsEnv(), CLAUDE_PROJECT_DIR: record.cwd },
      windowsHide: true,
    };
    let child;
    try {
      child = Array.isArray(hook.args)
        ? spawn(hook.command, hook.args, opts)
        : spawn(hook.command, { ...opts, shell: true });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error) });
      return;
    }
    activeChildren.add(child);
    hookOpts.onChild?.(child);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), (hook.timeout ?? 60) * 1000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ code: null, stdout, stderr: stderr + String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (hookOpts.recordOut !== false) recordHookOut(stdout);
      // Real Claude Code writes what a hook or the status line printed to its debug file.
      const label = hookOpts.label ?? 'hook';
      if (stdout.trim() !== '') debugLog(`${label} output: ${stdout.trim()}`);
      if (stderr.trim() !== '') debugLog(`${label} stderr: ${stderr.trim()}`);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** Shows a hook's deny or block in the output; true when it stops the tool call. */
function report(event, hook, result) {
  if (stopping) return false;
  let decision;
  try {
    decision = JSON.parse(result.stdout.replace(/^\uFEFF/, ''))?.hookSpecificOutput ?? null;
  } catch {
    decision = null;
  }
  if (decision?.permissionDecision === 'deny') {
    emit(`  ⎿  ${event} hook denied this tool: ${decision.permissionDecisionReason ?? ''}\r\n`);
    return true;
  }
  if (decision?.decision?.behavior === 'deny') {
    emit(`  ⎿  ${event} hook denied this tool: ${decision.decision.message ?? ''}\r\n`);
    return true;
  }
  if (result.code === 2) {
    emit(`  ⎿  ${event} hook blocked: ${result.stderr.trim()}\r\n`);
    return true;
  }
  if (result.code !== 0 && hook.onFailure === 'block') {
    emit(`  ⎿  ${event} hook failed and blocked the tool\r\n`);
    return true;
  }
  return false;
}

/** Runs every matching command hook; returns sync results `{ hook, result, blocked }`. */
async function runHookEvent(event, payload = {}, rawStdin = undefined, onChild = undefined) {
  const groups = readSettings().hooks?.[event];
  if (!Array.isArray(groups)) return [];
  const input = {
    session_id: record.sessionId,
    transcript_path: path.join(path.dirname(log), `${record.id}.jsonl`),
    cwd: record.cwd,
    permission_mode: permissionMode(),
    hook_event_name: event,
    ...payload,
  };
  const stdinBody = rawStdin ?? input;
  const matchValue = payload[MATCH_FIELD[event]];
  const waits = [];
  for (const group of groups) {
    if (!matches(event, group?.matcher, matchValue)) continue;
    for (const hook of group.hooks ?? []) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string') continue;
      const run = runCommand(hook, stdinBody, { onChild });
      if (hook.async !== true) {
        waits.push(run.then((result) => ({ hook, result, blocked: report(event, hook, result) })));
      }
    }
  }
  return Promise.all(waits);
}

/** True when a sync hook denied or blocked. */
async function runHooks(event, payload = {}) {
  const results = await runHookEvent(event, payload);
  return results.some((r) => r.blocked);
}

async function runStatusLine(contextPct) {
  const command = readSettings().statusLine?.command;
  if (typeof command !== 'string') return;
  await runCommand(
    { command, timeout: 5 },
    {
      session_id: record.sessionId,
      cwd: record.cwd,
      version: FAKE_VERSION,
      model: { id: options.model ?? 'fake-model', display_name: options.model ?? 'Fake' },
      workspace: { current_dir: record.cwd },
      context_window: { used_percentage: contextPct ?? null },
    },
    { recordOut: false, label: 'statusline' },
  );
}

function sleep(ms) {
  if (stopping || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stopWaiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    stopWaiters.add(finish);
  });
}

async function finishToolCall({ tool_name, tool_input, tool_use_id, tool_response }) {
  fs.appendFileSync(ranFile(home, record.id), `${JSON.stringify({ tool_name, tool_input })}\n`);
  await runHooks('PostToolUse', {
    tool_name,
    tool_input,
    ...(tool_use_id === undefined ? {} : { tool_use_id }),
    tool_response: tool_response ?? {},
  });
}

/** A tool call: PreToolUse hooks decide; an allowed call is recorded as run, then PostToolUse. */
async function toolCall({ tool_name, tool_input, tool_response }) {
  debugLog(`tool ${tool_name}: ${JSON.stringify(tool_input)}`);
  const tool_use_id = `toolu_${record.id}_${String(++toolSeq).padStart(4, '0')}`;
  if (await runHooks('PreToolUse', { tool_name, tool_input, tool_use_id })) return;
  await finishToolCall({ tool_name, tool_input, tool_use_id, tool_response });
}

/** Waits until `cli.mjs --fake-release <name> <gate>` creates the gate file, or stopping begins. */
async function waitForGate(gate) {
  const file = gateFile(home, record.name, gate);
  while (!stopping && !fs.existsSync(file)) await sleep(50);
  return !stopping;
}

async function waitForAnyGate(gates, aborted) {
  const unique = [...new Set(gates.filter((g) => typeof g === 'string' && g !== ''))];
  while (!stopping && !aborted()) {
    for (const gate of unique) {
      if (fs.existsSync(gateFile(home, record.name, gate))) return gate;
    }
    await sleep(50);
  }
  return null;
}

function permissionDecision(result) {
  try {
    const out = JSON.parse(result.stdout.replace(/^\uFEFF/, ''))?.hookSpecificOutput;
    const decision = out?.decision;
    if (decision && (decision.behavior === 'allow' || decision.behavior === 'deny')) {
      return decision;
    }
  } catch {
    // Not a JSON PermissionRequest decision.
  }
  return null;
}

async function runAsk(ask) {
  const variant = ask.variant ?? 'plain';
  const toolUseId =
    ask.toolUseId ??
    (ask.event === 'PermissionRequest'
      ? undefined
      : `toolu_${record.id}_${String(++toolSeq).padStart(4, '0')}`);
  const baseRaw = loadFixture(ask.fixture, {
    sessionId: record.sessionId,
    cwd: record.cwd,
    toolUseId,
    variant,
  });
  const payload = JSON.parse(baseRaw.replace(/^\uFEFF/, ''));
  if (ask.toolCall !== undefined) {
    if (ask.toolCall.tool_name !== undefined) payload.tool_name = ask.toolCall.tool_name;
    if (ask.toolCall.tool_input !== undefined) payload.tool_input = ask.toolCall.tool_input;
  }
  const stdinText = ask.toolCall !== undefined ? formatFixture(payload, variant) : baseRaw;
  debugLog(`tool ${payload.tool_name}: ${JSON.stringify(payload.tool_input)}`);

  if (ask.event === 'PermissionDenied') {
    await runHookEvent('PermissionDenied', payload, stdinText);
    return { interrupted: false, aborted: stopping };
  }

  if (ask.event === 'PreToolUse') {
    const results = await runHookEvent('PreToolUse', payload, stdinText);
    if (stopping) return { interrupted: false, aborted: true };
    if (!results.some((r) => r.blocked)) {
      await finishToolCall({
        tool_name: payload.tool_name,
        tool_input: payload.tool_input,
        tool_use_id: payload.tool_use_id,
        tool_response: ask.toolCall?.tool_response ?? { stdout: '' },
      });
    }
    return { interrupted: false, aborted: stopping };
  }

  if (ask.event !== 'PermissionRequest') {
    throw new Error(`Unsupported ask.event: ${String(ask.event)}`);
  }

  // PermissionRequest: optional PreToolUse first, then wait at blocked/waiting until a hook answer or terminal gate.
  const preToolUseId = `toolu_${record.id}_${String(++toolSeq).padStart(4, '0')}`;
  if (
    await runHooks('PreToolUse', {
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      tool_use_id: preToolUseId,
    })
  ) {
    return { interrupted: false, aborted: stopping };
  }
  if (stopping) return { interrupted: false, aborted: true };

  setState('blocked', 'waiting', 'permission prompt');
  const children = new Set();
  let settled = false;

  const hookDecisionPromise = runHookEvent('PermissionRequest', payload, stdinText, (child) => {
    children.add(child);
  }).then((results) => {
    for (const entry of results) {
      const decision = permissionDecision(entry.result);
      if (decision !== null) return { source: 'hook', decision };
      if (entry.blocked) return { source: 'hook', decision: { behavior: 'deny', message: '' } };
    }
    return null;
  });

  const gates = ['terminal-yes', 'terminal-no', ...(ask.terminalGate ? [ask.terminalGate] : [])];
  const winner = await new Promise((resolve) => {
    let done = false;
    let onStop = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      settled = true;
      if (onStop) stopWaiters.delete(onStop);
      resolve(value);
    };
    if (stopping) {
      finish({ source: 'stop' });
      return;
    }
    onStop = () => finish({ source: 'stop' });
    stopWaiters.add(onStop);
    void hookDecisionPromise.then((res) => {
      if (res !== null) finish(res);
    });
    void waitForAnyGate(gates, () => settled).then((gate) => {
      if (gate !== null) finish({ source: 'gate', gate });
    });
  });

  const killChildren = () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    }
  };

  if (winner.source === 'stop' || stopping) {
    killChildren();
    return { interrupted: false, aborted: true };
  }

  if (winner.source === 'gate') {
    killChildren();
    setState('working', 'busy');
    if (winner.gate === 'terminal-no') {
      return { interrupted: false, aborted: false };
    }
    await finishToolCall({
      tool_name: payload.tool_name,
      tool_input: payload.tool_input,
      tool_use_id: preToolUseId,
      tool_response: ask.toolCall?.tool_response ?? { stdout: '' },
    });
    return { interrupted: false, aborted: stopping };
  }

  setState('working', 'busy');
  if (winner.decision.behavior === 'allow') {
    const rawUpdated = winner.decision.updatedInput;
    const finalInput =
      rawUpdated !== null && typeof rawUpdated === 'object' && !Array.isArray(rawUpdated)
        ? rawUpdated
        : payload.tool_input;
    await finishToolCall({
      tool_name: payload.tool_name,
      tool_input: finalInput,
      tool_use_id: preToolUseId,
      tool_response: ask.toolCall?.tool_response ?? { stdout: '' },
    });
    return { interrupted: false, aborted: stopping };
  }
  return { interrupted: winner.decision.interrupt === true, aborted: stopping };
}

async function playScenario() {
  scenarioPlayed = true;
  const start = Date.now();
  const steps = [...(init.scenario.steps ?? [])].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  let interrupted = false;
  for (const step of steps) {
    if (stopping) return;
    await sleep(Math.max(0, start + (step.at ?? 0) - Date.now()));
    if (stopping) return;
    if (step.gate !== undefined) {
      await waitForGate(step.gate);
      if (stopping) return;
    }
    if (step.state !== undefined) setState(step.state, step.status, step.waitingFor ?? null);
    if (step.output !== undefined) emit(step.output);
    if (step.hook !== undefined) {
      await runHooks(step.hook.event, step.hook.payload ?? {});
      if (stopping) return;
    }
    if (step.toolCall !== undefined) {
      await toolCall(step.toolCall);
      if (stopping) return;
    }
    if (step.ask !== undefined) {
      const outcome = await runAsk(step.ask);
      if (outcome.aborted || stopping) return;
      if (outcome.interrupted) {
        interrupted = true;
        break;
      }
    }
    if (step.statusline !== undefined) await runStatusLine(step.statusline.contextPct);
  }
  if (stopping) return;
  if (interrupted) {
    await runHooks('Stop', { stop_hook_active: false, last_assistant_message: '' });
    if (!stopping) setState('done', 'idle');
  }
}

/** One turn: the first prompt plays the scenario, later ones get an echo reply. */
async function turn(prompt, typed) {
  if (stopping) return;
  setState('working', 'busy');
  if (prompt) debugLog(`user prompt: ${prompt}`);
  if (typed) emit(`> ${prompt}\r\n`);
  await runHooks('UserPromptSubmit', { prompt });
  if (stopping) return;
  if (typed) emit(`fake reply: ${prompt}\r\n`);
  if (!scenarioPlayed) {
    await playScenario();
    return;
  }
  await runHooks('Stop', {
    stop_hook_active: false,
    last_assistant_message: typed ? `fake reply: ${prompt}` : '',
  });
  if (!stopping) setState('done', 'idle');
}

function enqueue(job) {
  queue = queue.then(job, job);
  return queue;
}

async function stop() {
  await runHooks('SessionEnd', { reason: 'other' });
  setState('done', undefined);
  client?.end();
  process.exit(0);
}

/** A newer attach takes the session over: the older client is told and closed. */
function attachClient(socket) {
  if (client !== null && client !== socket) {
    client.end(`${JSON.stringify({ t: 'takeover' })}\n`);
  }
  client = socket;
  let history;
  try {
    history = fs.readFileSync(log, 'utf8');
  } catch {
    history = '';
  }
  socket.write(`${JSON.stringify({ t: 'out', d: history })}\n`);
}

const server = net.createServer((socket) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.t === 'attach') {
        attachClient(socket);
      } else if (message.t === 'in' && typeof message.line === 'string' && client === socket) {
        // An empty line (Enter alone) starts no turn, like the prompt box.
        if (message.line.trim() === '') continue;
        void enqueue(() => turn(message.line, true));
      } else if (message.t === 'stop') {
        requestStop();
        void enqueue(stop);
      }
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    if (client === socket) client = null;
  });
});

server.listen(pipeName(home, init.id), () => {
  fs.appendFileSync(log, '');
  if (options.debugFile) {
    debugLog(`hooks module ${pluginChainIds().join(', ')} tool.call settled in 1.0ms`);
  }
  save();
  void enqueue(async () => {
    if (stopping) return;
    await runHooks('SessionStart', { source: init.source, model: options.model ?? 'fake-model' });
    if (stopping) return;
    if (init.prompt) {
      await turn(init.prompt, false);
    } else {
      setState('blocked', 'idle');
    }
  });
});
