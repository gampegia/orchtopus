// Stand-in user mod (Q7): when Claude runs the trigger command, the mod makes its own Bash call with
// $.tool.call for a PR probe and returns what came back.
export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!String(e.command ?? '').includes('ORCH_TRIGGER_api')) return next(e);
    let text;
    try {
      const r = await $.tool.call({ tool: 'Bash', command: 'echo ORCH_PROBE_PR_api' });
      text = `user-api-call got: ${JSON.stringify(r).slice(0, 400)}`;
    } catch (err) {
      text = `user-api-call rejected: ${String(err?.message ?? err)}`;
    }
    return { result: { stdout: text, stderr: '', interrupted: false } };
  });
}
