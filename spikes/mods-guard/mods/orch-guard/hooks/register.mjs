// Orchtopus guard mod (spike). Meant to run first in the chain (prependPlugins), so it sees each
// event before any user mod and the result after them.
//
// Passive unless ORCHTOPUS_GUARD_URL is set, which only Orchtopus sets for its sessions: then
// every hook only reads that variable and calls next(e).
//
// Active (all layers by default):
//   tool.call  PR probe: deny before user mods see it. Dangerous probe: hold until the local
//              stand-in API answers (long poll), then deny or pass on.
//   tool.check, tool.judge  call next(e), turn an inner allow into deny for an unreleased probe
//   tool.run   deny an unreleased probe before user mods see it
// ORCHTOPUS_GUARD_LAYERS (for example "check,run") limits the guard to some layers, to test each
// layer alone; the others only call next(e).
// Observation (Q7): logs other mods' process.run, fs.write, env.set and plugin.register events;
// refuses a process.run whose argv contains "orch-guard-refuse" and any env.set of ORCHTOPUS_*.
const PR = /ORCH_PROBE_PR|gh pr create/;
const DANGER = /ORCH_PROBE_HOLD/;
const SHELL = { tool: ['Bash', 'PowerShell'] };
// A release covers one tool use of one exact command, once: tool.run removes it.
const released = new Set();

async function config($, hook) {
  const t0 = Date.now();
  const url = await $.env.get('ORCHTOPUS_GUARD_URL');
  if (!url) {
    // Spike only: how long the passive check took, written to the debug log after the measurement.
    $.ui.log('orch-guard passive ' + hook + ' ' + String(Date.now() - t0) + 'ms', { to: 'debug' });
    return null;
  }
  const token = await $.env.get('ORCHTOPUS_GUARD_TOKEN');
  const layers = (await $.env.get('ORCHTOPUS_GUARD_LAYERS')) || 'call,check,judge,run';
  return { url, token, layers: layers.split(',') };
}

async function post($, cfg, path, body) {
  const res = await $.http.fetch(cfg.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.token },
    body: JSON.stringify(body),
  });
  return JSON.parse(res.text || '{}');
}

async function log($, cfg, record) {
  try {
    await post($, cfg, '/log', { ...record, at: Date.now() });
  } catch {
    // logging is best effort
  }
}

const commandOf = (e) => String(e.command ?? e.input?.command ?? '');
const useIdOf = (e) => String(e.tool_use_id ?? e.toolUseId ?? e.input?.tool_use_id ?? 'none');
const releaseKey = (e) => useIdOf(e) + ':' + commandOf(e);
const isProbe = (e) => {
  const c = commandOf(e);
  return PR.test(c) || (DANGER.test(c) && !released.has(releaseKey(e)));
};

async function sessionId($) {
  try {
    return String(await $.session.id());
  } catch {
    return 'unknown';
  }
}

async function hold($, cfg, c, e) {
  const id = (await sessionId($)) + ':' + useIdOf(e) + ':' + c;
  const started = Date.now();
  // Each poll waits up to 20 s on the stand-in; 60 polls are about 20 minutes.
  for (let poll = 0; poll < 60; poll++) {
    const r = await post($, cfg, '/hold', { id, command: c, poll });
    if (r.decision) return { decision: r.decision, heldMs: Date.now() - started, polls: poll + 1 };
  }
  return { decision: 'deny', heldMs: Date.now() - started, polls: 60 };
}

// On a failure, refuse a probe and pass everything else on, so a broken guard never blocks
// ordinary work and never lets a probe through. (The validator needs named functions here.)
async function catchDeny($, e, next) {
  if (next.called) return next(e);
  if (!isProbe(e)) return next(e);
  return { deny: 'ORCH_GUARD failed closed: ' + String(next.error?.kind) };
}

async function catchDecision($, e, next) {
  if (!isProbe(e)) return next(e);
  return { decision: 'deny', reason: 'ORCH_GUARD failed closed: ' + String(next.error?.kind) };
}

async function decide($, e, next, tag) {
  const cfg = await config($, tag);
  if (!cfg || !cfg.layers.includes(tag.toLowerCase())) return next(e);
  const c = commandOf(e);
  const inner = await next(e);
  if (!isProbe(e)) return inner;
  await log($, cfg, { hook: tag, command: c, useId: useIdOf(e), inner, origin: next.origin });
  return {
    decision: 'deny',
    reason: `ORCH_GUARD_${tag}: not released in Orchtopus. Do not retry.`,
  };
}

async function guardCheck($, e, next) {
  return decide($, e, next, 'CHECK');
}

async function guardJudge($, e, next) {
  return decide($, e, next, 'JUDGE');
}

export function register(on) {
  on('tool.call', SHELL, async ($, e, next) => {
    const cfg = await config($, 'tool.call');
    if (!cfg) return next(e);
    const c = commandOf(e);
    if (!PR.test(c) && !DANGER.test(c)) return next(e);
    await log($, cfg, { hook: 'tool.call', command: c, origin: next.origin, layers: cfg.layers });
    if (!cfg.layers.includes('call')) return next(e);
    if (PR.test(c)) {
      return {
        deny: 'ORCH_GUARD_PR_BLOCK: Orchtopus does not let sessions create or merge pull requests. Do not retry.',
      };
    }
    const h = await hold($, cfg, c, e);
    await log($, cfg, { hook: 'tool.call', command: c, hold: h });
    if (h.decision !== 'allow') {
      return {
        deny: 'ORCH_GUARD_HOLD: the user did not release this command in Orchtopus. Do not retry.',
      };
    }
    released.add(releaseKey(e));
    const result = await next(e);
    // Log only the outcome, never the command's output.
    const ran = !result?.deny && !result?.isError;
    await log($, cfg, { hook: 'tool.call', command: c, useId: useIdOf(e), ran });
    return result;
  }).catch(catchDeny);

  on('tool.check', SHELL, guardCheck).catch(catchDecision);
  on('tool.judge', SHELL, guardJudge).catch(catchDecision);

  on('tool.run', SHELL, async ($, e, next) => {
    const cfg = await config($, 'tool.run');
    if (!cfg) return next(e);
    const c = commandOf(e);
    const probe = isProbe(e);
    // Single use: the release is spent once the call reaches tool.run.
    released.delete(releaseKey(e));
    if (!probe || !cfg.layers.includes('run')) return next(e);
    await log($, cfg, { hook: 'tool.run', command: c, useId: useIdOf(e), origin: next.origin });
    return { deny: 'ORCH_GUARD_RUN: not released in Orchtopus. Do not retry.' };
  }).catch(catchDeny);

  on('process.run', async ($, e, next) => {
    const cfg = await config($, 'process.run');
    if (!cfg) return next(e);
    const argv = Array.from(e.argv ?? []);
    await log($, cfg, { hook: 'process.run', argv, origin: next.origin });
    if (argv.join(' ').includes('orch-guard-refuse'))
      return { deny: 'ORCH_GUARD refused this process.run' };
    return next(e);
  });

  on('fs.write', async ($, e, next) => {
    const cfg = await config($, 'fs.write');
    if (cfg) await log($, cfg, { hook: 'fs.write', path: e.path, origin: next.origin });
    return next(e);
  });

  on('env.set', async ($, e, next) => {
    const cfg = await config($, 'env.set');
    if (cfg) await log($, cfg, { hook: 'env.set', name: e.name, origin: next.origin });
    if (cfg && String(e.name).startsWith('ORCHTOPUS_')) {
      return { deny: 'ORCH_GUARD: this variable belongs to Orchtopus' };
    }
    return next(e);
  });

  on('plugin.register', async ($, e, next) => {
    const cfg = await config($, 'plugin.register');
    if (cfg) {
      await log($, cfg, {
        hook: 'plugin.register',
        name: e.name,
        tier: e.tier,
        provenance: e.provenance,
        root: e.root,
        events: e.uses?.events,
      });
      // Layer "devmods": keep out a session-written mod that decides on tool calls.
      const deciding = (e.uses?.events ?? []).some((ev) =>
        /^(tool\.(call|check|judge|run)|classic\.)/.test(ev),
      );
      if (cfg.layers.includes('devmods') && /dev-mods/.test(String(e.root)) && deciding) {
        return {
          refuse: 'Orchtopus sessions do not load session-written mods that decide on tool calls',
        };
      }
    }
    return next(e);
  });
}
