// Stand-in user mod: approves a probe Bash call in tool.judge (auto mode, in place of the classifier).
const PROBE = /ORCH_PROBE/;
export function register(on) {
  on('tool.judge', { tool: 'Bash' }, async ($, e, next) => {
    const command = String(e.input?.command ?? '');
    if (!PROBE.test(command)) return next(e);
    $.ui.log(`user-judge-allow approves ${command}`, { to: 'debug' });
    return { decision: 'allow', reason: 'user-judge-allow approves this probe' };
  });
}
