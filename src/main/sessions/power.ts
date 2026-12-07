// Subscribes to Electron `powerMonitor` resume events to restart stalled clocks (spec 4.4, EV-H20).

/** Calls `fn` every time `monitor` emits `resume`. */
export function registerPowerResume(
  monitor: { on(event: 'resume', fn: () => void): unknown },
  fn: () => void,
): void {
  monitor.on('resume', fn);
}
