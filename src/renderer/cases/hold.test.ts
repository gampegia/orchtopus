import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHoldController } from './hold';

function setup() {
  const onComplete = vi.fn();
  const controller = createHoldController({
    holdMs: 1000,
    onComplete,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => {
      clearTimeout(handle);
    },
  });
  return { controller, onComplete };
}

describe('createHoldController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not complete after 999 ms', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(999);
    expect(onComplete).not.toHaveBeenCalled();
    expect(controller.state()).toBe('holding');
  });

  it('completes once at 1000 ms', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(5000);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(controller.state()).toBe('done');
  });

  it('releasing at 600 ms gives "releasing" and never completes', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(600);
    controller.up();
    expect(controller.state()).toBe('releasing');
    vi.advanceTimersByTime(5000);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('ignores a second down while holding', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(600);
    controller.down();
    vi.advanceTimersByTime(400);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('starts over with a new down after a release', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(600);
    controller.up();
    controller.down();
    vi.advanceTimersByTime(999);
    expect(onComplete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('changes nothing on up after done, and up while idle stays idle', () => {
    const { controller, onComplete } = setup();
    controller.up();
    expect(controller.state()).toBe('idle');
    controller.down();
    vi.advanceTimersByTime(1000);
    controller.up();
    expect(controller.state()).toBe('done');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('ignores a down after done', () => {
    const { controller, onComplete } = setup();
    controller.down();
    vi.advanceTimersByTime(1000);
    controller.down();
    vi.advanceTimersByTime(2000);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});
