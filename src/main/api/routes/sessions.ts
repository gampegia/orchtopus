// Session routes (spec section 4). The service runs every change as a logged action and
// publishes through the state tracker; these handlers only validate and answer.
//   POST   /v1/sessions                 StartSessionInput → 201 SessionView (idempotent by requestId;
//                                       409 { error, field: 'base' } when the fetch failed)
//   POST   /v1/sessions/:id/open        { cols, rows, resume? } → 200 { terminalId } (409 for a
//                                       stopped or failed session unless resume is true)
//   POST   /v1/sessions/:id/stop        {} → 204
//   DELETE /v1/sessions/:id             { confirm: true, deleteIgnored?: { digest } } → 204
//                                       (409 for a dirty worktree; 409 IgnoredFilesError when
//                                       ignored files are not confirmed by their digest)
//   POST   /v1/sessions/:id/reveal      { target: 'explorer' | 'vscode' } → 204
//   POST   /v1/sessions/starts/:requestId/cancel
//                                       {} → 204 once the cancel is logged; the start stops at
//                                       its next checkpoint and its POST answers 409. 404 for an
//                                       unknown start, 409 when it is too late (done, or
//                                       claude --bg began).
import type { SessionService } from '../../sessions/session-service';
import type { RouteTable } from '../router';
import {
  cancelStartSchema,
  openSessionSchema,
  parseBody,
  removeSessionSchema,
  requestIdSchema,
  revealSessionSchema,
  startSessionSchema,
} from '../schemas';

export function createSessionRoutes(deps: { service: SessionService }): RouteTable {
  const { service } = deps;
  return {
    'POST /v1/sessions': async (req) => {
      const input = parseBody(startSessionSchema, req.body);
      return { status: 201, body: await service.start(input) };
    },
    'POST /v1/sessions/:id/open': async (req) => {
      const { resume, ...size } = parseBody(openSessionSchema, req.body);
      const id = req.params['id'] ?? '';
      const opened = await service.open(id, size, { resume: resume === true });
      return { status: 200, body: opened };
    },
    'POST /v1/sessions/:id/stop': async (req) => {
      await service.stop(req.params['id'] ?? '');
      return { status: 204 };
    },
    'DELETE /v1/sessions/:id': async (req) => {
      const { confirm, deleteIgnored } = parseBody(removeSessionSchema, req.body);
      await service.remove(req.params['id'] ?? '', confirm, deleteIgnored ?? null);
      return { status: 204 };
    },
    'POST /v1/sessions/starts/:requestId/cancel': (req) => {
      parseBody(cancelStartSchema, req.body);
      const requestId = parseBody(requestIdSchema, req.params['requestId'] ?? '');
      service.cancelStart(requestId);
      return Promise.resolve({ status: 204 });
    },
    'POST /v1/sessions/:id/reveal': async (req) => {
      const { target } = parseBody(revealSessionSchema, req.body);
      await service.reveal(req.params['id'] ?? '', target);
      return { status: 204 };
    },
  };
}
