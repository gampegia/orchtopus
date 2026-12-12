// The notification reset (spec 4.5): Settings > "Reset notifications" removes the toast
// registration, so the next start writes it again.
//   POST /v1/notifications/reset → 200 { ok: true } | { ok: false, reason }
// The reset never throws (`resetRegistration`); a failure is an answer the dialog shows.
import type { ResetResult } from '../../notify/registration';
import type { RouteTable } from '../router';

export function createNotificationRoutes(deps: { reset: () => Promise<ResetResult> }): RouteTable {
  return {
    'POST /v1/notifications/reset': async () => ({ status: 200, body: await deps.reset() }),
  };
}
