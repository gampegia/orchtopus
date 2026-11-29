// Validate-only mod (Q4): a classic.PreToolUse hook that passes the event on.
export function register(on) {
  on('classic.PreToolUse', async ($, e, next) => next(e));
}
