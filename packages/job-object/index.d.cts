/** An open Windows Job Object created by this module. */
export interface Job {
  readonly __job: unique symbol;
}

export interface JobObjectAddon {
  /** A new job with KILL_ON_JOB_CLOSE and no breakaway. */
  create(): Job;
  /**
   * Puts a live child process in the job, with the descendants it already started (recognised by
   * parent PID and creation time); returns how many descendants it added. Throws with code
   * `WIN32_<n>` when the process itself cannot be assigned.
   */
  assign(job: Job, pid: number): number;
  /** How many processes are in the job now. */
  activeProcesses(job: Job): number;
  /** Ends every process in the job; the job stays open. */
  terminate(job: Job, exitCode: number): void;
  /** Closes the handle, ending what is still in the job. Idempotent. */
  close(job: Job): void;
}

/** The addon, or `undefined` when it is not available (other platforms, missing or broken build). */
export function loadJobObject(): JobObjectAddon | undefined;
