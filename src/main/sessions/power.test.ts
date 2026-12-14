import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { registerPowerResume } from './power';

describe('registerPowerResume', () => {
  it('registerPowerResume calls fn on every resume', () => {
    const monitor = new EventEmitter();
    const fn = vi.fn();

    registerPowerResume(monitor, fn);
    expect(fn).toHaveBeenCalledTimes(0);

    monitor.emit('resume');
    expect(fn).toHaveBeenCalledTimes(1);

    monitor.emit('resume');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
