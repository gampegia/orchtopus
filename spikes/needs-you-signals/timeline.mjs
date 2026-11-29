// Prints one session's merged timeline: steps, hooks, http hooks, status line
// runs and `agents --json` changes, in time order, relative to the first record.
// Usage: node timeline.mjs <short id> [--from <epoch ms>] [--to <epoch ms>] [--no-status]
import { forSession } from './drive.mjs';
import { parseArgs, paths, readJsonl } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
const id = a._[0];
const match = forSession(id);
const rows = [
  ...readJsonl(paths.steps),
  ...readJsonl(paths.hooks),
  ...readJsonl(paths.http),
  ...(a['no-status'] ? [] : readJsonl(paths.status)),
  ...readJsonl(paths.agents).map((r) => ({ ...r, t: r.t1 })),
]
  .filter(match)
  .filter((r) => (!a.from || r.t >= Number(a.from)) && (!a.to || r.t <= Number(a.to)))
  .sort((x, y) => x.t - y.t);

const short = (s, n = 90) => (s ?? '').toString().replace(/\s+/g, ' ').slice(0, n);
function describe(r) {
  const i = r.input ?? {};
  switch (r.src) {
    case 'step':
      return `STEP ${r.step} ${short(r.text ?? r.key ?? r.note ?? '')}`;
    case 'agents':
      return `AGENTS ${r.state}/${r.status ?? '-'}${r.waitingFor ? '/' + r.waitingFor : ''} (poll ${r.t1 - r.t0} ms)`;
    case 'status':
      return `status`;
    case 'http':
      return `HTTP ${r.phase} ${r.event} ${r.heldMs ?? r.afterMs ?? ''}`;
    case 'hook': {
      let d = '';
      if (r.event === 'Notification') d = `${i.notification_type} "${short(i.message, 60)}"`;
      else if (
        r.event?.includes('Tool') ||
        r.event === 'PermissionRequest' ||
        r.event === 'PermissionDenied'
      )
        d = `${i.tool_name ?? ''} ${short(JSON.stringify(i.tool_input ?? i.tool_calls ?? ''), 70)}`;
      else if (r.event === 'Stop')
        d = `active=${i.stop_hook_active} "${short(i.last_assistant_message, 60)}"`;
      else if (r.event === 'UserPromptSubmit') d = `"${short(i.prompt, 60)}"`;
      else if (r.event === 'SessionStart') d = `source=${i.source}`;
      else if (r.event === 'MessageDisplay') d = short(JSON.stringify(i).slice(0, 200), 100);
      return `HOOK ${r.event} ${d}`;
    }
    default:
      return JSON.stringify(r).slice(0, 120);
  }
}
const t0 = rows[0]?.t ?? 0;
let statusRun = 0;
for (const r of rows) {
  if (r.src === 'status') {
    statusRun++;
    continue;
  }
  if (statusRun) {
    console.log(`${' '.repeat(10)}  (${statusRun} status line runs)`);
    statusRun = 0;
  }
  console.log(`${((r.t - t0) / 1000).toFixed(2).padStart(9)}s  ${describe(r)}`);
}
if (statusRun) console.log(`${' '.repeat(10)}  (${statusRun} status line runs)`);
