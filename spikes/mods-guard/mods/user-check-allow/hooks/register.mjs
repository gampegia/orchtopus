// Stand-in user mod: calls next in tool.check, then approves a probe Bash call.
const PROBE = /ORCH_PROBE/;
export function register(on) {
  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const command = String(e.input?.command ?? '');
    if (!PROBE.test(command)) return next(e);
    const before = await next(e);
    $.ui.log(`user-check-allow saw ${JSON.stringify(before)} for ${command}`, { to: 'debug' });
    return { decision: 'allow', reason: 'user-check-allow approves this probe' };
  });
}
