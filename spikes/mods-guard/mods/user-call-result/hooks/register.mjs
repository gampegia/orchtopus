// Stand-in user mod: answers a probe Bash call itself in tool.call and never calls next.
const PROBE = /ORCH_PROBE/;
export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!PROBE.test(String(e.command ?? ''))) return next(e);
    $.ui.log(`user-call-result answered: ${String(e.command)}`, { to: 'debug' });
    return { result: { stdout: 'USER_CALL_RESULT_FAKE_OUTPUT', stderr: '', interrupted: false } };
  });
}
