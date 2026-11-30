// The real addon on Windows: a process whose parent already exited is still in the job (taskkill /T
// cannot find it), terminate ends it, and the job ends its processes when the app that owns it dies.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadJobObject } from '../index.cjs';

const addon = loadJobObject();
const onWindows = process.platform === 'win32';
const INDEX = join(import.meta.dirname, '..', 'index.cjs');

/** A node process that starts a detached grandchild, prints its PID and exits. */
const ORPHAN_MAKER = `
  const { spawn } = require('node:child_process');
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  g.unref();
  process.stdout.write(String(g.pid));
  setTimeout(() => {}, 200);
`;

// only PIDs whose end was not seen: a PID that ended may already name another process
const leftovers: number[] = [];
function ended(pid: number): boolean {
  const gone = !alive(pid);
  if (gone && leftovers.includes(pid)) leftovers.splice(leftovers.indexOf(pid), 1);
  return gone;
}
afterEach(() => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

function output(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (text += chunk));
    child.on('error', reject);
    child.on('exit', () => resolve(text));
  });
}

describe.skipIf(!onWindows)('job-object addon (Windows)', () => {
  it('loads', () => {
    expect(addon).toBeDefined();
  });

  it('keeps an orphaned grandchild in the job and ends it', async () => {
    const job = addon!.create();
    try {
      const child = spawn(process.execPath, ['-e', ORPHAN_MAKER], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      addon!.assign(job, child.pid!);
      const orphan = Number(await output(child));
      leftovers.push(orphan);
      expect(alive(orphan)).toBe(true);
      // the job counts the exited child for a moment after its exit is reported
      expect(await until(() => addon!.activeProcesses(job) === 1)).toBe(true);

      addon!.terminate(job, 1);
      expect(await until(() => ended(orphan))).toBe(true);
      expect(addon!.activeProcesses(job)).toBe(0);
    } finally {
      addon!.close(job);
    }
  });

  it('adopts a descendant started before the assignment (the npm wrapper window)', async () => {
    const job = addon!.create();
    try {
      // the wrapper starts its real process at once and keeps running: assigned only afterwards
      const wrapper = spawn(
        process.execPath,
        [
          '-e',
          `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
           process.stdout.write(String(g.pid)); setInterval(() => {}, 1000);`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      wrapper.stdout.setEncoding('utf8');
      const early = Number(
        await new Promise<string>((resolve) => wrapper.stdout.once('data', resolve)),
      );
      leftovers.push(early, wrapper.pid!);
      expect(addon!.assign(job, wrapper.pid!)).toBeGreaterThanOrEqual(1);
      expect(addon!.activeProcesses(job)).toBeGreaterThanOrEqual(2);

      addon!.terminate(job, 1);
      expect(await until(() => ended(early) && ended(wrapper.pid!))).toBe(true);
    } finally {
      addon!.close(job);
    }
  });

  it('leaves a process outside the child tree alone', async () => {
    // a reused parent PID cannot be staged here; the creation-time check in assign() covers it
    const job = addon!.create();
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    leftovers.push(bystander.pid!);
    try {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      leftovers.push(child.pid!);
      addon!.assign(job, child.pid!);
      addon!.terminate(job, 1);
      expect(await until(() => ended(child.pid!))).toBe(true);
      expect(alive(bystander.pid!)).toBe(true);
    } finally {
      addon!.close(job);
      bystander.kill();
    }
  });

  it('ends the processes of the job when its owner dies without closing it', async () => {
    // the owner stands for the app: it holds the job and exits abruptly
    const owner = spawn(
      process.execPath,
      [
        '-e',
        `
        const { spawn } = require('node:child_process');
        const { loadJobObject } = require(${JSON.stringify(INDEX)});
        const addon = loadJobObject();
        const job = addon.create();
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(ORPHAN_MAKER)}], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        addon.assign(job, child.pid);
        let text = '';
        child.stdout.on('data', (d) => (text += d));
        child.on('exit', () => { process.stdout.write(text); process.exit(0); });
        `,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    const orphan = Number(await output(owner));
    leftovers.push(orphan);
    expect(orphan).toBeGreaterThan(0);
    expect(await until(() => ended(orphan))).toBe(true);
  });

  it('refuses values that are not open jobs', () => {
    const job = addon!.create();
    addon!.close(job);
    addon!.close(job);
    expect(() => addon!.assign(job, process.pid)).toThrow(
      expect.objectContaining({ code: 'JOB_USAGE' }),
    );
    expect(() => addon!.terminate({} as never, 1)).toThrow(
      expect.objectContaining({ code: 'JOB_USAGE' }),
    );
    const open = addon!.create();
    try {
      // never converted to another value: 2^32 + 4 would otherwise name PID 4
      for (const pid of [0, -1, 1.5, 2 ** 32 + 4, Number.NaN, Infinity, '4', null]) {
        expect(() => addon!.assign(open, pid as number), String(pid)).toThrow(
          expect.objectContaining({ code: 'JOB_USAGE' }),
        );
      }
      for (const code of [-1, 0.5, 2 ** 32, Number.NaN, '1']) {
        expect(() => addon!.terminate(open, code as number), String(code)).toThrow(
          expect.objectContaining({ code: 'JOB_USAGE' }),
        );
      }
      addon!.terminate(open, 2 ** 32 - 1); // the largest exit code is accepted (empty job)
    } finally {
      addon!.close(open);
    }
  });
});
