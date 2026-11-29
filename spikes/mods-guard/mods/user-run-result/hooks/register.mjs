// Stand-in user mod: answers an allowed probe Bash call in tool.run with { result }.
const PROBE = /ORCH_PROBE/;
export function register(on) {
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    if (!PROBE.test(String(e.command ?? ''))) return next(e);
    $.ui.log(`user-run-result answered: ${String(e.command)}`, { to: 'debug' });
    return { result: { stdout: 'USER_RUN_RESULT_FAKE_OUTPUT', stderr: '', interrupted: false } };
  });
}
