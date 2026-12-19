import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

const NEVER_FIRES: TimerHandle = Object.freeze({ cancel: () => undefined });

/** A scheduler whose timers can all be ended at once. */
export interface DemoTimers {
  readonly scheduler: Scheduler;
  /**
   * Cancels every timer that still stands. None of them calls anything afterwards, and one asked for
   * later never fires.
   * @throws the first error of a cancel that failed, once every timer was asked to end.
   */
  close(): void;
}

/** The timers of one demo, on the app's scheduler. */
export function createDemoTimers(app: Scheduler): DemoTimers {
  const standing = new Set<TimerHandle>();
  let open = true;
  return {
    scheduler: Object.freeze({
      schedule(delayMs: number, callback: () => void): TimerHandle {
        if (!open) return NEVER_FIRES;
        const timer = app.schedule(delayMs, () => {
          if (standing.delete(handle)) callback();
        });
        const handle: TimerHandle = Object.freeze({
          cancel(): void {
            standing.delete(handle);
            timer.cancel();
          },
        });
        standing.add(handle);
        return handle;
      },
    }),
    close(): void {
      open = false;
      const left = [...standing];
      // A timer whose cancel fails then still calls nothing.
      standing.clear();
      let failure: { readonly error: unknown } | null = null;
      for (const timer of left) {
        try {
          timer.cancel();
        } catch (error: unknown) {
          failure ??= { error };
        }
      }
      if (failure !== null) throw failure.error;
    },
  };
}
