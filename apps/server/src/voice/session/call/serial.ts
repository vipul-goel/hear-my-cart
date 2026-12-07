/*
 * Keeps the work of one call in order. Inbound messages and every call into the call flow are
 * tasks: a task posted while another runs waits until that one has finished, so the flow is never
 * entered while it is already running, even when a flow method calls back into the session and
 * that call leads to another flow call.
 */

export interface SerialRunner {
  /** Runs `task` now when idle; otherwise after the work in progress, in the order posted. */
  post(task: () => void): void;
  /**
   * Runs `task` now, inside the work in progress if there is any. When idle, the tasks it posts
   * run before this returns.
   */
  enter(task: () => void): void;
}

/** `failed` hears about a task that threw; the task's own handler should have caught it first. */
export function createSerialRunner(failed: (error: unknown) => void): SerialRunner {
  const waiting: (() => void)[] = [];
  let busy = false;

  const run = (task: () => void): void => {
    try {
      task();
    } catch (error) {
      try {
        failed(error);
      } catch {
        // Nothing more can be done with it.
      }
    }
  };

  const drain = (): void => {
    for (let task = waiting.shift(); task !== undefined; task = waiting.shift()) run(task);
  };

  return Object.freeze({
    post(task: () => void): void {
      waiting.push(task);
      if (busy) return;
      busy = true;
      try {
        drain();
      } finally {
        busy = false;
      }
    },
    enter(task: () => void): void {
      if (busy) {
        run(task);
        return;
      }
      busy = true;
      try {
        run(task);
        drain();
      } finally {
        busy = false;
      }
    },
  });
}
