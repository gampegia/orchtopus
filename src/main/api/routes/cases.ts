// Case and danger-classify routes (spec 1.2, 2.2, 2.3, 4.3, ruling C3).
// Hook routes scope strictly to the caller's own session token; decision/redeliver/inbox are `ui` only.
import type { ClassifyInput, Verdict } from '../../../shared/cases';
import { hashToolInput } from '../../../shared/hash';
import { SIGNATURE_TTL_S } from '../../../shared/signed-types';
import { withClassifyTimeout } from '../../cases/case-service';
import type { AppDetector } from '../../danger/app-detector';
import type { DecisionKeys } from '../../cases/decision-keys';
import type { CaseService } from '../../cases/types';
import type { Store } from '../../store/event-log';
import { getSession } from '../../store/projections';
import type { AuditSink } from '../audit';
import { HttpError, type RouteTable } from '../router';
import {
  answerQuerySchema,
  classifyRequestSchema,
  decisionBodySchema,
  holdParamsSchema,
  holdStartBodySchema,
  openCaseSchema,
  parseBody,
  redeliverBodySchema,
} from '../schemas';

export interface CaseRoutesDeps {
  cases: CaseService;
  store: Store;
  keys: DecisionKeys;
  classify?: (input: ClassifyInput & { sessionId?: string }) => Promise<Verdict>;
  detector?: Pick<AppDetector, 'classify' | 'rulesVersion'>;
  clock: () => Date;
  audit: AuditSink;
  rulesVersion?: string | ((projectId: string) => string);
}

const ANSWER_ROUTE = 'GET /v1/cases/:id/answer';
const CLASSIFY_ROUTE = 'POST /v1/danger/classify';
const CLASSIFY_FAILED = 'The danger check failed';

export function createCaseRoutes(deps: CaseRoutesDeps): RouteTable {
  return {
    'POST /v1/cases': async (req) => {
      const body = parseBody(openCaseSchema, req.body);
      return { status: 200, body: await deps.cases.open(body, req.caller) };
    },
    [ANSWER_ROUTE]: async (req) => {
      if (req.caller.capability !== 'hook' || req.caller.sessionId === null) {
        deps.audit({
          route: ANSWER_ROUTE,
          presented: req.caller.capability,
          sessionId: req.caller.sessionId,
          reason: 'A hook token is needed',
        });
        throw new HttpError(403, 'A hook token is needed');
      }
      const { nonce, waitSeconds } = parseBody(answerQuerySchema, req.query);
      const id = req.params['id'] ?? '';
      const result = await deps.cases.poll(
        id,
        { sessionId: req.caller.sessionId, nonce, waitSeconds },
        req.signal,
      );
      if (result === 'unknown') {
        const existing = deps.cases.get(id);
        if (existing && existing.sessionId !== req.caller.sessionId) {
          deps.audit({
            route: ANSWER_ROUTE,
            presented: req.caller.capability,
            sessionId: req.caller.sessionId,
            reason: 'A hook token can poll its own session cases only',
          });
          throw new HttpError(403, 'The case belongs to another session');
        }
        throw new HttpError(404, 'Unknown case');
      }
      return { status: 200, body: result };
    },
    'POST /v1/cases/:id/decision': async (req) => {
      const body = parseBody(decisionBodySchema, req.body);
      return { status: 200, body: await deps.cases.decide(req.params['id'] ?? '', body) };
    },
    'POST /v1/cases/:id/redeliver': async (req) => {
      const body = parseBody(redeliverBodySchema, req.body);
      return {
        status: 200,
        body: await deps.cases.sendAgain(req.params['id'] ?? '', body.holdMs),
      };
    },
    // M3 wave 1 (A8): the server-measured hold. Input is checked first (422); the service stubs
    // answer 404 until lane 2.
    'POST /v1/cases/:id/hold': (req) =>
      Promise.resolve().then(() => {
        parseBody(holdStartBodySchema, req.body);
        return { status: 200, body: deps.cases.startHold(req.params['id'] ?? '') };
      }),
    'DELETE /v1/cases/:id/hold/:holdId': (req) =>
      Promise.resolve().then(() => {
        const { holdId } = parseBody(holdParamsSchema, req.params);
        deps.cases.cancelHold(req.params['id'] ?? '', holdId);
        return { status: 204 };
      }),
    'GET /v1/inbox': () => Promise.resolve({ status: 200, body: deps.cases.inbox() }),
    [CLASSIFY_ROUTE]: async (req) => {
      const body = parseBody(classifyRequestSchema, req.body);
      if (req.caller.capability !== 'hook' || req.caller.sessionId !== body.sessionId) {
        deps.audit({
          route: CLASSIFY_ROUTE,
          presented: req.caller.capability,
          sessionId: req.caller.sessionId,
          reason: 'A hook token can classify for its own session only',
        });
        throw new HttpError(403, 'A hook token can classify for its own session only');
      }
      const session = getSession(deps.store.db, body.sessionId);
      if (!session) throw new HttpError(404, 'Unknown session');
      let inputHash: string;
      try {
        inputHash = hashToolInput(body.tool, body.input);
      } catch {
        deps.audit({
          route: CLASSIFY_ROUTE,
          presented: req.caller.capability,
          sessionId: req.caller.sessionId,
          reason: 'The tool input has no command text to bind',
        });
        throw new HttpError(422, 'The tool input has no command text to bind');
      }
      let verdict: Verdict;
      const classifyFn = deps.detector?.classify ?? deps.classify;
      if (!classifyFn) throw new HttpError(503, CLASSIFY_FAILED);
      try {
        verdict = await withClassifyTimeout(
          classifyFn({
            tool: body.tool,
            input: body.input,
            cwd: body.cwd,
            worktree: session.worktreePath,
            projectId: session.projectId,
            sessionId: body.sessionId,
            ...(body.host === undefined ? {} : { host: body.host }),
          }),
        );
      } catch {
        // Fail closed with a static reason: the error text may hold the command (spec 3.5).
        deps.audit({
          route: CLASSIFY_ROUTE,
          presented: req.caller.capability,
          sessionId: req.caller.sessionId,
          reason: CLASSIFY_FAILED,
        });
        throw new HttpError(503, CLASSIFY_FAILED);
      }
      const rulesVersion =
        deps.detector !== undefined
          ? deps.detector.rulesVersion(session.projectId)
          : typeof deps.rulesVersion === 'function'
            ? deps.rulesVersion(session.projectId)
            : (deps.rulesVersion ?? '1');
      const signed = deps.keys.signVerdict({
        v: 1,
        askerNonce: body.askerNonce,
        sessionId: body.sessionId,
        inputHash,
        cwd: body.cwd,
        rulesVersion,
        verdict,
        expiresAt: new Date(deps.clock().getTime() + SIGNATURE_TTL_S * 1000).toISOString(),
        // The verdict is bound to the host it was asked for, only when the request named one.
        ...(body.host === undefined ? {} : { host: body.host }),
      });
      return { status: 200, body: signed };
    },
  };
}
