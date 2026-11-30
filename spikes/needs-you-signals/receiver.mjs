// HTTP hook receiver on 127.0.0.1 with a bearer token. Logs every request and
// when the client closes it. Answers as `policy.json["http:<Event>@<short id>"]`
// or, if that key is missing, `policy.json["http:<Event>"]` says:
//   empty (default)  200 with an empty body at once
//   hold             never answer; wait until the client closes the request
//   allow | deny     a PermissionRequest decision after `delayMs`
//   answer           for AskUserQuestion: allow with updatedInput.answers set to
//                    option `pick` (1-based, default 2) of every question
// Usage: node receiver.mjs
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { PORT, log, paths, readJson } from './lib.mjs';

const token = readFileSync(paths.token, 'utf8').trim();
let seq = 0;

createServer((req, res) => {
  const id = ++seq;
  const t0 = Date.now();
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      input = { unparsed: body };
    }
    const event = input.hook_event_name ?? 'unknown';
    const sid = input.session_id;
    if (req.headers.authorization !== `Bearer ${token}`) {
      log(paths.http, { src: 'http', phase: 'unauthorized', id, event });
      res.writeHead(401).end();
      return;
    }
    const all = readJson(paths.policy, {});
    const policy = all[`http:${event}@${String(sid).slice(0, 8)}`] ??
      all[`http:${event}`] ?? { mode: 'empty' };
    log(paths.http, { src: 'http', phase: 'in', id, event, sid, mode: policy.mode, input });
    res.on('close', () => {
      if (!res.writableEnded)
        log(paths.http, {
          src: 'http',
          phase: 'client-closed',
          id,
          event,
          sid,
          heldMs: Date.now() - t0,
        });
    });
    req.socket.on('close', () =>
      log(paths.http, {
        src: 'http',
        phase: 'socket-closed',
        id,
        event,
        sid,
        afterMs: Date.now() - t0,
      }),
    );
    if (policy.mode === 'hold') return;
    setTimeout(
      () => {
        if (res.destroyed) return;
        let out = '';
        if (
          event === 'PermissionRequest' &&
          policy.mode === 'answer' &&
          input.tool_name === 'AskUserQuestion'
        ) {
          // Answer an AskUserQuestion from the card: allow with updatedInput.answers,
          // picking option number `pick` (1-based) of every question.
          const qs = input.tool_input?.questions ?? [];
          const answers = Object.fromEntries(
            qs.map((q) => [q.question, q.options?.[Number(policy.pick ?? 2) - 1]?.label ?? '']),
          );
          out = JSON.stringify({
            hookSpecificOutput: {
              hookEventName: event,
              decision: { behavior: 'allow', updatedInput: { ...input.tool_input, answers } },
            },
          });
        } else if (
          event === 'PermissionRequest' &&
          (policy.mode === 'allow' || policy.mode === 'deny')
        ) {
          const decision =
            policy.mode === 'deny'
              ? { behavior: 'deny', message: policy.message ?? 'Denied.' }
              : { behavior: 'allow' };
          out = JSON.stringify({ hookSpecificOutput: { hookEventName: event, decision } });
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(out);
        log(paths.http, {
          src: 'http',
          phase: 'out',
          id,
          event,
          sid,
          body: out,
          afterMs: Date.now() - t0,
        });
      },
      Number(policy.delayMs ?? 0),
    );
  });
}).listen(PORT, '127.0.0.1', () => console.log(`receiver on 127.0.0.1:${PORT}`));
