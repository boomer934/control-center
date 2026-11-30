// The processes of one agent session, held in Windows Job Objects (ADR 0022): one job per child
// (a Claude run, the Codex app-server), so everything the child starts from then on is in its job,
// including processes whose parent already exited, which `taskkill /T` cannot find.
//
// - The child goes in its job right after the spawn, together with any process it already started
//   in that moment (the addon adopts them by parent PID and creation time).
// - Stopping a child ends its job (`killTree`): the child and all it started, orphans included.
// - A child that exits by itself keeps its job while something it started is still running: a
//   server the agent left behind lives until the session closes, as before, but no longer after.
//   The job is checked again until it is empty, then released.
// - Closing the group ends every job, waits a little for its processes to be gone (`drain`) and
//   closes the handles. If the app dies, Windows closes the handles and KILL_ON_JOB_CLOSE ends the
//   processes.
//
// Without the addon (another platform, a broken build) nothing is contained and `killTree` falls
// back to taskkill.
import type { ChildProcess } from 'node:child_process';
import { loadJobObject, type Job, type JobObjectAddon } from '@control-center/job-object';

/** Exit code given to the processes a job ends. */
export const JOB_EXIT_CODE = 1;
/** The job still counts a child for a moment after its exit is reported: first check after this. */
export const RELEASE_CHECK_MS = 1000;
/** Then, while something the child started still runs, check again this often. */
export const RELEASE_RECHECK_MS = 5000;
/** How long a session's close() waits for the processes of its jobs to be gone. */
export const DRAIN_MS = 2000;
/** How often `drain` looks at the jobs. */
const DRAIN_POLL_MS = 50;

export interface ProcessGroup {
  /** Puts a just-started child in a new job. False: not contained, taskkill stays the fallback. */
  contain(child: ChildProcess): boolean;
  /** Ends the child's job (the child and what it started). False if it has none or that failed. */
  end(child: ChildProcess): boolean;
  /**
   * Ends every job and waits until their processes are gone or `ms` pass: TerminateJobObject only
   * starts the termination. Nothing is closed: call `close()` after.
   */
  drain(ms: number): Promise<void>;
  /** Ends every job of the group and closes their handles. Idempotent. */
  close(): void;
}

export interface ProcessGroupOptions {
  /** Called at most once per group, when a child could not be contained on Windows. */
  onUncontained?: (error: unknown) => void;
  /** Test seams. `null`: no addon. */
  addon?: JobObjectAddon | null;
  platform?: NodeJS.Platform;
  releaseCheckMs?: number;
  releaseRecheckMs?: number;
}

export function createProcessGroup(options: ProcessGroupOptions = {}): ProcessGroup {
  const platform = options.platform ?? process.platform;
  const addon =
    platform !== 'win32'
      ? undefined
      : options.addon === undefined
        ? loadJobObject()
        : (options.addon ?? undefined);
  const jobs = new Map<ChildProcess, Job>();
  const checks = new Map<ChildProcess, NodeJS.Timeout>();
  let closed = false;
  let reported = false;

  const uncontained = (error: unknown) => {
    if (reported) return;
    reported = true;
    options.onUncontained?.(error);
  };
  const endJob = (job: Job): boolean => {
    try {
      addon?.terminate(job, JOB_EXIT_CODE);
      return true;
    } catch {
      return false;
    }
  };
  /** Processes still in the job; unknown counts as one, so the job is kept. */
  const active = (job: Job): number => {
    try {
      return addon?.activeProcesses(job) ?? 0;
    } catch {
      return 1;
    }
  };
  const release = (child: ChildProcess) => {
    clearTimeout(checks.get(child));
    checks.delete(child);
    const job = jobs.get(child);
    if (!job) return;
    jobs.delete(child);
    addon?.close(job);
  };
  /** After the child exited: release its job once empty, checking again while it is not. */
  const scheduleRelease = (child: ChildProcess, ms: number) => {
    const timer = setTimeout(() => {
      checks.delete(child);
      const job = jobs.get(child);
      if (!job || closed) return;
      if (active(job) === 0) release(child);
      else scheduleRelease(child, options.releaseRecheckMs ?? RELEASE_RECHECK_MS);
    }, ms);
    timer.unref?.();
    checks.set(child, timer);
  };

  return {
    contain(child) {
      if (platform !== 'win32' || closed) return false;
      if (!addon) {
        uncontained(new Error('The Job Object addon is not available'));
        return false;
      }
      // the PID is safe to name only while the child is alive: Node holds its process handle
      // until the exit is reported, so Windows cannot give the PID to another process before
      const pid = child.pid;
      if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
      let job: Job | undefined;
      try {
        job = addon.create();
        addon.assign(job, pid);
      } catch (error) {
        if (job) addon.close(job);
        uncontained(error);
        return false;
      }
      jobs.set(child, job);
      child.once('exit', () => {
        if (jobs.has(child)) scheduleRelease(child, options.releaseCheckMs ?? RELEASE_CHECK_MS);
      });
      return true;
    },
    end(child) {
      const job = jobs.get(child);
      return job !== undefined && endJob(job);
    },
    async drain(ms) {
      if (jobs.size === 0) return;
      for (const job of jobs.values()) endJob(job);
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && [...jobs.values()].some((job) => active(job) > 0)) {
        await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS));
      }
    },
    close() {
      closed = true;
      for (const [child, job] of [...jobs]) {
        endJob(job);
        release(child);
      }
      for (const timer of checks.values()) clearTimeout(timer);
      checks.clear();
    },
  };
}
