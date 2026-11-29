// Validate-only mod (Q4): a classic.PermissionRequest hook that passes the event on.
export function register(on) {
  on('classic.PermissionRequest', async ($, e, next) => next(e));
}
