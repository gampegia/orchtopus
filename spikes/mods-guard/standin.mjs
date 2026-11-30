// Local HTTP stand-in for the Orchtopus API that the guard mod talks to (127.0.0.1, bearer token).
//   POST /log   {…}                       appends the body to logs/guard.jsonl
//   POST /hold  {session, command, id}    long poll: answers {pending:true} after at most 20 s, or
//                                         {decision} once hold-policy.json says so
// hold-policy.json: { "answer": "allow" | "deny", "afterMs": 45000 } — the answer is given that long
// after the first /hold request for this id. Missing file: stay pending (the guard keeps holding).
// Usage: node standin.mjs   (runs until killed)
import { createServer } from 'node:http';
import { appendJsonl, paths, readToken, STANDIN_PORT } from './lib.mjs';
import { readFileSync } from 'node:fs';

const token = readToken();
const firstSeen = new Map();
const policy = () => {
  try {
    return JSON.parse(readFileSync(paths.holdPolicy, 'utf8'));
  } catch {
    return null;
  }
};

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers.authorization !== `Bearer ${token}`) {
    appendJsonl(paths.standinLog, { url: req.url, refused: 'bad token' });
    return send(401, { error: 'token' });
  }
  let data = {};
  try {
    data = JSON.parse(body || '{}');
  } catch {
    /* keep {} */
  }
  if (req.url === '/log') {
    appendJsonl(paths.guardLog, data);
    return send(200, { ok: true });
  }
  if (req.url === '/hold') {
    const id = String(data.id ?? data.command);
    if (!firstSeen.has(id)) firstSeen.set(id, Date.now());
    const started = firstSeen.get(id);
    appendJsonl(paths.standinLog, { hold: id, poll: data.poll, heldMs: Date.now() - started });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const p = policy();
      if (p && Date.now() - started >= (p.afterMs ?? 0)) {
        appendJsonl(paths.standinLog, {
          hold: id,
          decision: p.answer,
          heldMs: Date.now() - started,
        });
        return send(200, { decision: p.answer });
      }
      if (Date.now() >= deadline) return send(200, { pending: true });
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  send(404, { error: 'unknown' });
});
server.listen(STANDIN_PORT, '127.0.0.1', () =>
  console.log(`standin on 127.0.0.1:${STANDIN_PORT}, logs ${paths.guardLog}`),
);
