// Detector routes of M3 wave 1 (C3c): the program of a case and the trust action, and the
// detector settings and trusted programs of a project. All `ui`, 503 before ready
// (src/shared/capabilities.ts). Task 0 declares them; every handler answers 404 until lane 4.
//   GET    /v1/cases/:id/program              → ProgramInfoView
//   POST   /v1/cases/:id/trust                  TrustBody
//   GET    /v1/projects/:id/detector          → DetectorSettingsView
//   POST   /v1/projects/:id/detector            DetectorSettingsBody
//   DELETE /v1/projects/:id/trusted/:trustId
import type { CaseService } from '../../cases/types';
import type { AppDetector } from '../../danger/app-detector';
import type { SessionService } from '../../sessions/session-service';
import type { Store } from '../../store/event-log';
import { HttpError, type RouteHandler, type RouteTable } from '../router';

export interface DetectorRoutesDeps {
  store: Store;
  cases: Pick<CaseService, 'get' | 'callOf' | 'claimHold'>;
  detector: AppDetector;
  sessions: Pick<SessionService, 'refreshRules'>;
  clock: () => Date;
}

const notBuilt: RouteHandler = () => Promise.reject(new HttpError(404, 'Not built yet'));

// The deps are named now so startup wires them once; lane 4 reads them.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function createDetectorRoutes(_deps: DetectorRoutesDeps): RouteTable {
  return {
    'GET /v1/cases/:id/program': notBuilt,
    'POST /v1/cases/:id/trust': notBuilt,
    'GET /v1/projects/:id/detector': notBuilt,
    'POST /v1/projects/:id/detector': notBuilt,
    'DELETE /v1/projects/:id/trusted/:trustId': notBuilt,
  };
}
