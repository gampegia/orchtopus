// Test helper of the session service: start checks for M1-only tests, on the fail-closed
// defaults (no admitted mod, every built-in rule at its default, no launch flags).
import type { SessionStartChecks } from './start-checks';

export function failClosedChecks(): SessionStartChecks {
  return {
    prepareMods: () =>
      Promise.resolve({
        allowedMods: [],
        disabledPluginIds: [],
        notice: null,
        scan: { byCwd: new Map(), loginText: null },
      }),
    setNotice: () => undefined,
    rules: () =>
      Promise.resolve({
        changed: false,
        ruleSettings: { disabled: [], enabled: [], exemptRegenerable: false },
        projectRules: [],
      }),
    allowRules: () => [],
    launchFlags: () => [],
    onResumed: () => undefined,
  };
}
