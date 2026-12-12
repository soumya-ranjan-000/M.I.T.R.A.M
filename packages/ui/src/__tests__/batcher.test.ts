import { describe, expect, it } from 'vitest';
import { createBatcher, type Timer } from '../batcher';

/**
 * A fake frame clock. The real one is `requestAnimationFrame`, which a test cannot wait for
 * without being slow and flaky, so the timer is injected and frames are advanced by hand.
 */
function fakeTimer() {
  let nextHandle = 1;
  const booked = new Map<number, () => void>();
  const cancelled: number[] = [];
  let scheduled = 0;

  const timer: Timer = {
    schedule(run) {
      scheduled++;
      const handle = nextHandle++;
      booked.set(handle, run);
      return handle;
    },
    cancel(handle) {
      cancelled.push(handle);
      booked.delete(handle);
    },
  };

  return {
    timer,
    cancelled,
    get scheduled() {
      return scheduled;
    },
    /** Runs whatever this frame had booked. */
    frame() {
      const runs = [...booked.values()];
      booked.clear();
      for (const run of runs) run();
    },
  };
}

function setup() {
  const clock = fakeTimer();
  const batches: number[][] = [];
  const batcher = createBatcher<number>((batch) => void batches.push(batch), clock.timer);
  return { clock, batches, batcher };
}

describe('createBatcher: delivery', () => {
  it('delivers a burst as one batch, in the order it arrived', () => {
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    batcher.add(2);
    batcher.add(3);

    // Nothing is delivered until the frame runs: that is what makes a fast stream one render.
    expect(batches).toEqual([]);
    clock.frame();
    expect(batches).toEqual([[1, 2, 3]]);
  });

  it('books one frame for a burst, not one per event', () => {
    const { clock, batcher } = setup();
    batcher.add(1);
    batcher.add(2);
    batcher.add(3);
    expect(clock.scheduled).toBe(1);
  });

  it('books a fresh frame for the next burst', () => {
    // The handle has to be cleared when a frame runs. If it is not, the batcher looks like it
    // still has a delivery booked and every later event waits for a frame that already happened.
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    clock.frame();
    batcher.add(2);
    expect(clock.scheduled).toBe(2);

    clock.frame();
    expect(batches).toEqual([[1], [2]]);
  });

  it('cancels nothing for a frame that has already run', () => {
    const { clock, batcher } = setup();
    batcher.add(1);
    clock.frame();
    expect(clock.cancelled).toEqual([]);
  });
});

describe('createBatcher: flush', () => {
  it('delivers what is waiting at once', () => {
    const { batches, batcher } = setup();
    batcher.add(1);
    batcher.add(2);
    batcher.flush();
    expect(batches).toEqual([[1, 2]]);
  });

  it('cancels the booked frame, so the batch is not delivered twice', () => {
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    batcher.flush();
    clock.frame();
    expect(batches).toEqual([[1]]);
  });

  it('delivers nothing when nothing is waiting', () => {
    // `streamEnd` flushes, and so does `error`. Delivering an empty batch would re-render the
    // whole transcript for no change.
    const { batches, batcher } = setup();
    batcher.flush();
    expect(batches).toEqual([]);
  });

  it('starts a new batch after flushing', () => {
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    batcher.flush();
    batcher.add(2);
    clock.frame();
    expect(batches).toEqual([[1], [2]]);
  });
});

describe('createBatcher: discard', () => {
  it('throws away what is waiting without delivering it', () => {
    // `loadMessages` discards: anything queued describes the transcript being replaced, and
    // applying it to the new one would corrupt it.
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    batcher.discard();
    clock.frame();
    expect(batches).toEqual([]);
  });

  it('cancels the booked frame', () => {
    const { clock, batcher } = setup();
    batcher.add(1);
    batcher.discard();
    expect(clock.cancelled).toEqual([1]);
  });

  it('leaves the batcher usable', () => {
    const { clock, batches, batcher } = setup();
    batcher.add(1);
    batcher.discard();
    batcher.add(2);
    clock.frame();
    expect(batches).toEqual([[2]]);
  });
});
