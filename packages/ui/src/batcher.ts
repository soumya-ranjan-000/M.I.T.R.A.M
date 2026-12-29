/**
 * Collects events and delivers them a frame at a time.
 *
 * A fast stream, or a burst of tool updates, then costs one render instead of dozens. The timer
 * is injected so this can be driven by a test without a browser.
 */
export interface Batcher<T> {
  /** Adds an event, scheduling a delivery if one is not already booked. */
  add(event: T): void;
  /** Delivers what is waiting now, instead of next frame. */
  flush(): void;
  /**
   * Throws away what is waiting, without delivering it.
   *
   * For when the events have stopped being meaningful: a different transcript has loaded, and
   * anything still queued describes the old one.
   */
  discard(): void;
}

export interface Timer {
  /** Books `run` for the next frame and returns a handle. Never returns 0. */
  schedule(run: () => void): number;
  cancel(handle: number): void;
}

/** The real timer: one delivery per animation frame. */
export const frameTimer: Timer = {
  schedule: (run) => requestAnimationFrame(run),
  cancel: (handle) => cancelAnimationFrame(handle),
};

export function createBatcher<T>(deliver: (batch: T[]) => void, timer: Timer = frameTimer): Batcher<T> {
  let queue: T[] = [];
  let handle = 0;

  const take = (): T[] => {
    if (handle) timer.cancel(handle);
    handle = 0;
    const batch = queue;
    queue = [];
    return batch;
  };

  return {
    add(event) {
      queue.push(event);
      // Only the first event of a frame books one; the rest join the batch already forming.
      handle ||= timer.schedule(() => {
        // Cleared first so `take` has nothing to cancel: this frame has already run.
        handle = 0;
        const batch = take();
        if (batch.length) deliver(batch);
      });
    },

    flush() {
      const batch = take();
      // Delivering an empty batch would make callers re-render for nothing.
      if (batch.length) deliver(batch);
    },

    discard() {
      take();
    },
  };
}
