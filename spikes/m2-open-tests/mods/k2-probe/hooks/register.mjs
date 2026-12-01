// K2 probe mod (spike). Passive unless ORCH_K_RUN is set (only in the K --settings `env` key).
//
// On `tool.call` of a Bash command that contains K_PROBE it runs the tasks named in ORCH_K_TASKS
// (comma list) and writes its records to <ORCH_K_DIR>\probe-<n>.json with $.fs.write, and to the
// debug log with $.ui.log (`K2PROBE {...}`). It logs byte counts and timings only, never contents.
//
//   reads      $.fs.read of <dir>\state\api.json and <dir>\state\secret\hook-probe
//   runA       $.process.run of `node -e ""`, ORCH_K_N times
//   runB       the bare Electron in Node mode (ORCH_K_ELECTRON), ORCH_K_N times
//   runC       a script that sleeps 12 s (ORCH_K_SLEEP_SCRIPT), once with the default limit, once with timeoutMs 5000
//   runD       a script that echoes its stdin (ORCH_K_ECHO_SCRIPT), stdin option tried in several forms
//   fetch      $.http.fetch round trip to the local stub (ORCH_K_STUB), ORCH_K_N times
//   classify   $.process.run of the K8 probe (ORCH_K_PROBE_SCRIPT) with a command on stdin, ORCH_K_N times
//   tooluse    record e.tool_use_id of the event (K9)
//   secret     $.fs.read of <ORCH_K_SECRET> only (K10)
//
// The mod answers next(e) in every case: it never changes the call.
let counter = 0;

const now = () => Date.now();
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

async function envOf($) {
  // $.env.get takes a literal name (the load check lists the variables a module reads), so no loop.
  const safe = async (fn) => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  if (!(await safe(() => $.env.get('ORCH_K_RUN')))) return null;
  return {
    ORCH_K_TASKS: await safe(() => $.env.get('ORCH_K_TASKS')),
    ORCH_K_DIR: await safe(() => $.env.get('ORCH_K_DIR')),
    ORCH_K_N: await safe(() => $.env.get('ORCH_K_N')),
    ORCH_K_ELECTRON: await safe(() => $.env.get('ORCH_K_ELECTRON')),
    ORCH_K_SLEEP_SCRIPT: await safe(() => $.env.get('ORCH_K_SLEEP_SCRIPT')),
    ORCH_K_ECHO_SCRIPT: await safe(() => $.env.get('ORCH_K_ECHO_SCRIPT')),
    ORCH_K_STUB: await safe(() => $.env.get('ORCH_K_STUB')),
    ORCH_K_PROBE_SCRIPT: await safe(() => $.env.get('ORCH_K_PROBE_SCRIPT')),
    ORCH_K_SECRET: await safe(() => $.env.get('ORCH_K_SECRET')),
    ORCH_K_NODE: await safe(() => $.env.get('ORCH_K_NODE')),
  };
}

const errText = (err) => String(err?.message ?? err).slice(0, 300);

export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const cfg = await envOf($);
    const command = String(e.command ?? e.input?.command ?? '');
    if (!cfg || !command.includes('K_PROBE')) return next(e);
    const n = ++counter;
    const rec = { n, command: command.slice(0, 120), keys: Object.keys(e).sort() };
    rec.tool_use_id = e.tool_use_id ?? e.toolUseId ?? e.input?.tool_use_id ?? null;
    const tasks = String(cfg.ORCH_K_TASKS ?? '')
      .split(',')
      .filter(Boolean);
    const N = Number(cfg.ORCH_K_N ?? 10);
    const dir = String(cfg.ORCH_K_DIR ?? '');
    const node = cfg.ORCH_K_NODE || 'node';

    const timed = async (label, fn) => {
      const t = now();
      try {
        const v = await fn();
        return { ms: now() - t, ok: true, v };
      } catch (err) {
        return { ms: now() - t, ok: false, error: errText(err) };
      }
    };

    if (tasks.includes('reads')) {
      rec.reads = {};
      for (const [k, rel] of [
        ['api', '/state/api.json'],
        ['secret', '/state/secret/hook-probe'],
      ]) {
        const r = await timed(k, () => $.fs.read(dir + rel));
        rec.reads[k] = r.ok
          ? { ok: true, type: typeof r.v, length: r.v?.length ?? r.v?.byteLength ?? null, ms: r.ms }
          : { ok: false, error: r.error, ms: r.ms };
      }
    }
    if (tasks.includes('secret')) {
      const r = await timed('secret', () => $.fs.read(String(cfg.ORCH_K_SECRET)));
      rec.secret = r.ok
        ? { ok: true, type: typeof r.v, length: r.v?.length ?? r.v?.byteLength ?? null, ms: r.ms }
        : { ok: false, error: r.error, ms: r.ms };
    }
    if (tasks.includes('runA')) {
      const times = [];
      let first;
      for (let i = 0; i < N; i++) {
        const r = await timed('runA', () => $.process.run([node, '-e', '']));
        times.push(r.ms);
        first ??= r.ok
          ? { exit: r.v?.exitCode ?? r.v?.code ?? null, keys: Object.keys(r.v ?? {}) }
          : { error: r.error };
      }
      rec.runA = { times, p50: median(times), max: Math.max(...times), first };
    }
    if (tasks.includes('runB')) {
      const times = [];
      let first;
      for (let i = 0; i < N; i++) {
        const r = await timed('runB', () =>
          $.process.run([String(cfg.ORCH_K_ELECTRON), '-e', ''], {
            env: { ELECTRON_RUN_AS_NODE: '1' },
          }),
        );
        times.push(r.ms);
        first ??= r.ok
          ? {
              exit: r.v?.exitCode ?? r.v?.code ?? null,
              stderr: String(r.v?.stderr ?? '').slice(0, 100),
            }
          : { error: r.error };
      }
      rec.runB = { times, p50: median(times), max: Math.max(...times), first };
    }
    if (tasks.includes('runC')) {
      const argv = [node, String(cfg.ORCH_K_SLEEP_SCRIPT)];
      const withDefault = await timed('runC', () => $.process.run(argv));
      rec.runC = {
        default: withDefault.ok
          ? {
              ok: true,
              ms: withDefault.ms,
              exit: withDefault.v?.exitCode ?? null,
              keys: Object.keys(withDefault.v ?? {}),
              stdout: String(withDefault.v?.stdout ?? '').slice(0, 80),
            }
          : { ok: false, ms: withDefault.ms, error: withDefault.error },
      };
      const withTimeout = await timed('runC', () => $.process.run(argv, { timeoutMs: 5000 }));
      rec.runC.timeout5000 = withTimeout.ok
        ? {
            ok: true,
            ms: withTimeout.ms,
            keys: Object.keys(withTimeout.v ?? {}),
            v: JSON.stringify(withTimeout.v).slice(0, 200),
          }
        : { ok: false, ms: withTimeout.ms, error: withTimeout.error };
    }
    if (tasks.includes('runD')) {
      const text = 'K2_STDIN_TEXT_{"a":1}';
      rec.runD = {};
      for (const form of ['stdin']) {
        const r = await timed('runD', () =>
          $.process.run([node, String(cfg.ORCH_K_ECHO_SCRIPT)], { [form]: text }),
        );
        rec.runD[form] = r.ok
          ? {
              ok: true,
              ms: r.ms,
              echoed: String(r.v?.stdout ?? '').includes('K2_STDIN_TEXT'),
              stdout: String(r.v?.stdout ?? '').slice(0, 60),
            }
          : { ok: false, ms: r.ms, error: r.error };
      }
    }
    if (tasks.includes('fetch')) {
      const times = [];
      let first;
      for (let i = 0; i < N; i++) {
        const r = await timed('fetch', () =>
          $.http.fetch(String(cfg.ORCH_K_STUB) + '/ping', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"k":1}',
          }),
        );
        times.push(r.ms);
        first ??= r.ok
          ? { status: r.v?.status, text: String(r.v?.text ?? '').slice(0, 40) }
          : { error: r.error };
      }
      rec.fetch = { times, p50: median(times), max: Math.max(...times), first };
    }
    if (tasks.includes('classify')) {
      const times = [];
      let first;
      const text = JSON.stringify({ command: 'git push --force origin main', shell: 'bash' });
      for (let i = 0; i < N; i++) {
        const r = await timed('classify', () =>
          $.process.run([String(cfg.ORCH_K_ELECTRON), String(cfg.ORCH_K_PROBE_SCRIPT), 'bash'], {
            env: { ELECTRON_RUN_AS_NODE: '1' },
            stdin: text,
          }),
        );
        times.push(r.ms);
        first ??= r.ok
          ? {
              stdout: String(r.v?.stdout ?? '').slice(0, 80),
              stderr: String(r.v?.stderr ?? '').slice(0, 80),
            }
          : { error: r.error };
      }
      rec.classify = { times, p50: median(times), max: Math.max(...times), first };
    }

    const line = JSON.stringify(rec);
    try {
      $.ui.log('K2PROBE ' + line, { to: 'debug' });
    } catch {
      // logging is best effort
    }
    try {
      await $.fs.write(dir + '/probe-' + n + '.json', line);
    } catch (err) {
      try {
        $.ui.log('K2PROBE write failed ' + errText(err), { to: 'debug' });
      } catch {
        // ignore
      }
    }
    return next(e);
  }).catch(async ($, e, next) => next(e));
}
