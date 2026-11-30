// The processes of a session in Job Objects (ADR 0022): one job per child, ended when the child is
// stopped, kept after a normal exit while something it started still runs, all ended on close.
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Job, JobObjectAddon } from '@control-center/job-object';
import { describe, expect, it } from 'vitest';
import { createProcessGroup, JOB_EXIT_CODE } from './process-group';

function fakeChild(pid = 4242) {
  const child = Object.assign(new EventEmitter(), {
    pid: pid as number | undefined,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    exit(code = 0) {
      child.exitCode = code;
      child.emit('exit', code, null);
    },
  });
  return child;
}
const asChild = (c: ReturnType<typeof fakeChild>) => c as unknown as ChildProcess;

interface FakeJob {
  id: number;
  pids: number[];
  active: number;
  terminated: number[];
  closed: boolean;
}

function fakeAddon(failAssign = false) {
  const jobs: FakeJob[] = [];
  const of = (job: Job) => job as unknown as FakeJob;
  const addon: JobObjectAddon = {
    create: () => {
      const job: FakeJob = { id: jobs.length, pids: [], active: 0, terminated: [], closed: false };
      jobs.push(job);
      return job as unknown as Job;
    },
    assign: (job, pid) => {
      if (failAssign) throw Object.assign(new Error('denied'), { code: 'WIN32_5' });
      of(job).pids.push(pid);
      of(job).active = 1;
      return 0;
    },
    activeProcesses: (job) => of(job).active,
    terminate: (job, code) => {
      if (of(job).closed) throw new Error('job closed');
      of(job).terminated.push(code);
      of(job).active = 0;
    },
    close: (job) => {
      of(job).closed = true;
    },
  };
  return { jobs, addon };
}

const win = { platform: 'win32' as const, releaseCheckMs: 0, releaseRecheckMs: 5 };
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('createProcessGroup', () => {
  it('puts each child in its own job and ends only that one', () => {
    const { jobs, addon } = fakeAddon();
    const group = createProcessGroup({ ...win, addon });
    const first = fakeChild(10);
    const second = fakeChild(20);
    expect(group.contain(asChild(first))).toBe(true);
    expect(group.contain(asChild(second))).toBe(true);
    expect(jobs.map((j) => j.pids)).toEqual([[10], [20]]);
    expect(group.end(asChild(second))).toBe(true);
    expect(jobs[0]?.terminated).toEqual([]);
    expect(jobs[1]?.terminated).toEqual([JOB_EXIT_CODE]);
  });

  it('releases the job of a child that exits with nothing left, keeps it otherwise', async () => {
    const { jobs, addon } = fakeAddon();
    const group = createProcessGroup({ ...win, addon });
    const clean = fakeChild(10);
    const leftover = fakeChild(20);
    group.contain(asChild(clean));
    group.contain(asChild(leftover));
    jobs[0]!.active = 0; // the child was the only process
    clean.exit();
    jobs[1]!.active = 1; // a server it started is still running
    leftover.exit();
    await tick();
    expect(jobs[0]?.closed).toBe(true);
    expect(jobs[1]?.closed).toBe(false);
    expect(group.end(asChild(clean))).toBe(false);

    group.close();
    expect(jobs[1]?.terminated).toEqual([JOB_EXIT_CODE]);
    expect(jobs[1]?.closed).toBe(true);
  });

  it('checks a kept job again and releases it once what the child left has exited', async () => {
    const { jobs, addon } = fakeAddon();
    const group = createProcessGroup({ ...win, addon });
    const child = fakeChild();
    group.contain(asChild(child));
    jobs[0]!.active = 1; // a process the child started outlives it
    child.exit();
    await tick();
    expect(jobs[0]?.closed).toBe(false);
    jobs[0]!.active = 0; // and exits later
    await new Promise((r) => setTimeout(r, 30));
    expect(jobs[0]?.closed).toBe(true);
    expect(jobs[0]?.terminated).toEqual([]);
  });

  it('drain ends every job and waits until their processes are gone', async () => {
    const { jobs, addon } = fakeAddon();
    let stubborn = 3; // the job reports processes for a few polls after the termination
    const slow: JobObjectAddon = {
      ...addon,
      activeProcesses: (job) => (stubborn-- > 0 ? 1 : addon.activeProcesses(job)),
    };
    const group = createProcessGroup({ ...win, addon: slow });
    group.contain(asChild(fakeChild(10)));
    group.contain(asChild(fakeChild(20)));
    await group.drain(2000);
    expect(jobs.map((j) => j.terminated)).toEqual([[JOB_EXIT_CODE], [JOB_EXIT_CODE]]);
    expect(stubborn).toBeLessThan(0);
    expect(jobs.every((j) => !j.closed)).toBe(true);
    group.close();
    expect(jobs.every((j) => j.closed)).toBe(true);
  });

  it('drain gives up after its time limit', async () => {
    const { addon } = fakeAddon();
    const group = createProcessGroup({
      ...win,
      addon: { ...addon, activeProcesses: () => 1 },
    });
    group.contain(asChild(fakeChild()));
    const started = Date.now();
    await group.drain(120);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('contains nothing once closed, and close is idempotent', () => {
    const { jobs, addon } = fakeAddon();
    const group = createProcessGroup({ ...win, addon });
    group.close();
    group.close();
    expect(group.contain(asChild(fakeChild()))).toBe(false);
    expect(jobs).toHaveLength(0);
  });

  it('does not name the PID of a child that already exited', () => {
    const { jobs, addon } = fakeAddon();
    const group = createProcessGroup({ ...win, addon });
    const child = fakeChild();
    child.exit(1);
    expect(group.contain(asChild(child))).toBe(false);
    const unspawned = fakeChild();
    unspawned.pid = undefined;
    expect(group.contain(asChild(unspawned))).toBe(false);
    expect(jobs).toHaveLength(0);
  });

  it('reports once and closes the job when a child cannot be assigned', () => {
    const { jobs, addon } = fakeAddon(true);
    const errors: unknown[] = [];
    const group = createProcessGroup({ ...win, addon, onUncontained: (e) => errors.push(e) });
    expect(group.contain(asChild(fakeChild(10)))).toBe(false);
    expect(group.contain(asChild(fakeChild(20)))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(jobs.every((j) => j.closed)).toBe(true);
    expect(group.end(asChild(fakeChild(10)))).toBe(false);
  });

  it('reports a missing addon on Windows only', () => {
    const errors: unknown[] = [];
    const onWindows = createProcessGroup({
      ...win,
      addon: null,
      onUncontained: (e) => errors.push(e),
    });
    expect(onWindows.contain(asChild(fakeChild()))).toBe(false);
    expect(errors).toHaveLength(1);

    const elsewhere = createProcessGroup({
      platform: 'linux',
      addon: null,
      onUncontained: (e) => errors.push(e),
    });
    expect(elsewhere.contain(asChild(fakeChild()))).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
