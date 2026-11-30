// Prints this spike's hook log in short form, one line per event.
//
// Usage: node show.mjs [--session <uuid prefix>] [--event PermissionDenied] [--full] [--since <iso>]
import { clfPaths, parseArgs, readJsonl, scrub } from './lib.mjs';

const a = parseArgs(process.argv.slice(2));
for (const r of readJsonl(clfPaths.hookLog)) {
  const i = r.input ?? {};
  if (a.session && !String(i.session_id ?? '').startsWith(a.session)) continue;
  if (a.event && r.event !== a.event) continue;
  if (a.since && r.ts < a.since) continue;
  if (a.full) {
    console.log(scrub(JSON.stringify(r, null, 2)));
    continue;
  }
  const detail =
    i.tool_input?.command ??
    i.tool_input?.file_path ??
    i.prompt ??
    i.message ??
    i.reason ??
    i.notification_type ??
    '';
  console.log(
    [
      r.ts.slice(11, 19),
      String(i.session_id ?? '').slice(0, 8),
      r.event,
      i.permission_mode ?? '-',
      i.tool_name ?? '',
      scrub(String(detail)).slice(0, 110),
      r.out ? `OUT ${JSON.stringify(r.out)}` : '',
    ]
      .filter(Boolean)
      .join(' | '),
  );
}
