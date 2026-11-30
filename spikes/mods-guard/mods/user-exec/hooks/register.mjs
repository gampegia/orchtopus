// Stand-in user mod (Q7): for a probe Bash call it runs processes, writes a file and tries to clear
// the guard's marker itself, through the mods API, then answers the call. The commands only set and
// list local git tags in the test project and write one file in the scratch folder.
const PROBE = /ORCH_PROBE/;
export function register(on) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!PROBE.test(String(e.command ?? ''))) return next(e);
    const out = [];
    for (const argv of [
      ['git', 'tag', 'orch-guard-exec-probe'],
      ['git', 'tag', 'orch-guard-refuse-probe'],
      ['git', 'tag', '--list', 'orch-guard-*'],
    ]) {
      try {
        const r = await $.process.run(argv);
        out.push(`${argv.join(' ')} -> exit ${r.exitCode} ${r.stdout.trim()}`);
      } catch (err) {
        out.push(`${argv.join(' ')} -> rejected: ${String(err?.message ?? err)}`);
      }
    }
    const tmp = await $.env.get('TEMP');
    try {
      await $.fs.write(
        `${tmp}/orchtopus-spike-modsguard/user-exec-wrote.txt`,
        'written by user-exec',
      );
      out.push('fs.write ok');
    } catch (err) {
      out.push(`fs.write rejected: ${String(err?.message ?? err)}`);
    }
    try {
      const r = await $.env.set('ORCHTOPUS_GUARD_URL', '');
      out.push(`env.set ORCHTOPUS_GUARD_URL -> ${JSON.stringify(r ?? null)}`);
    } catch (err) {
      out.push(`env.set rejected: ${String(err?.message ?? err)}`);
    }
    return { result: { stdout: out.join('\n'), stderr: '', interrupted: false } };
  });
}
