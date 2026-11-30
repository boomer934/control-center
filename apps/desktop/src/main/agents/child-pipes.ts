// A child's `close` comes only once every copy of its stdio pipes is closed. A process the agent
// started may inherit them (a dev server writing to the same stdout) and outlive the CLI: `close`
// would never come, the run would stay "running" and the session could not continue. After the
// CLI exits, its pipes get a moment to close by themselves, then they are closed here. The process
// that holds them keeps running, in its Job Object (ADR 0022), until the session closes.
import type { ChildProcess } from 'node:child_process';

/** How long a child's pipes may stay open after its exit before they are closed. */
export const PIPE_GRACE_MS = 1000;

export interface ClosePipesOptions {
  ms?: number;
  /** Runs first after the exit (ending the job, say); the wait starts once it settles. */
  first?: () => Promise<unknown>;
}

/** Call right after the spawn. Nothing is armed once `close` has come. */
export function closePipesAfterExit(child: ChildProcess, options: ClosePipesOptions = {}): void {
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  child.once('close', () => {
    closed = true;
    clearTimeout(timer);
  });
  child.once('exit', () => {
    // inside the chain: a `first` that throws before returning its promise is a failure too
    void Promise.resolve()
      .then(() => options.first?.())
      .catch(() => {})
      .then(() => {
        if (closed) return;
        // the output written before the exit is read by now: what is left belongs to the holder
        timer = setTimeout(() => {
          if (closed) return;
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
        }, options.ms ?? PIPE_GRACE_MS);
        timer.unref?.();
      });
  });
}
