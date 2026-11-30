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

const leftovers: number[] = [];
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
      expect(await until(() => !alive(orphan))).toBe(true);
      expect(addon!.activeProcesses(job)).toBe(0);
    } finally {
      addon!.close(job);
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
    expect(await until(() => !alive(orphan))).toBe(true);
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
      expect(() => addon!.assign(open, 0)).toThrow(expect.objectContaining({ code: 'JOB_USAGE' }));
    } finally {
      addon!.close(open);
    }
  });
});
