// The processes of one agent session, held in Windows Job Objects (ADR 0022): one job per child
// (a Claude run, the Codex app-server), so everything the child starts from then on is in its job,
// including processes whose parent already exited, which `taskkill /T` cannot find.
//
// - Stopping a child ends its job: the child and all it started.
// - A child that exits by itself keeps its job while something it started is still running: a
//   server the agent left behind lives until the session closes, as before, but no longer after.
// - Closing the group ends and closes every job. If the app dies, Windows closes the handles and
//   KILL_ON_JOB_CLOSE ends the processes.
//
// Without the addon (another platform, a broken build) nothing is contained and `killTree` falls
// back to taskkill.
import type { ChildProcess } from 'node:child_process';
import { loadJobObject, type Job, type JobObjectAddon } from '@control-center/job-object';

/** Exit code given to the processes a job ends. */
export const JOB_EXIT_CODE = 1;
/** The job still counts a child for a moment after its exit is reported: check again later. */
export const RELEASE_CHECK_MS = 1000;

export interface ProcessGroup {
  /** Puts a just-started child in a new job. False: not contained, taskkill stays the fallback. */
  contain(child: ChildProcess): boolean;
  /** Ends the child's job (the child and what it started). False if it has none or that failed. */
  end(child: ChildProcess): boolean;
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
  const release = (child: ChildProcess) => {
    const job = jobs.get(child);
    if (!job) return;
    jobs.delete(child);
    addon?.close(job);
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
        // keep the job while something the child started still runs (ended by close())
        const check = setTimeout(() => {
          const current = jobs.get(child);
          if (!current) return;
          try {
            if (addon.activeProcesses(current) === 0) release(child);
          } catch {
            // keep it: close() ends and releases it
          }
        }, options.releaseCheckMs ?? RELEASE_CHECK_MS);
        check.unref?.();
      });
      return true;
    },
    end(child) {
      const job = jobs.get(child);
      return job !== undefined && endJob(job);
    },
    close() {
      closed = true;
      for (const [child, job] of jobs) {
        endJob(job);
        release(child);
      }
    },
  };
}
