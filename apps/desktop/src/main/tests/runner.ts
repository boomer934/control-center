// How a confirmed suite runs (phase 5i.1, ADR 0025): in the session's folder, in a Job Object of
// its own (ADR 0022), with a minimal environment, with a time limit.
//
// - What runs is exactly what the user allowed. An npm script is not handed to npm, which would
//   read `package.json` again after the check and add its `pre`/`post` scripts: the approved
//   command runs by itself through the system's `cmd.exe` (as npm runs it), with the project's
//   `node_modules\.bin` folders first on PATH. pytest runs with the Python found on PATH, resolved
//   to its real path, which the confirmation shows and binds.
// - pytest starts from a fixed bootstrap that imports pytest before the session's folder is on
//   `sys.path`: a `pytest.py` of the project cannot stand in for the runner.
// - The file a run is limited to is a plain path (`TestFileSchema`): it goes through `cmd.exe`.
import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findOnPath } from '../claude/cli';
import type { DetectedSuite } from './suites';

/** A run past this is stopped and ends as `timeout`. */
export const TEST_TIMEOUT_MS = 15 * 60_000;
/**
 * After the run's process exited, how long its output may stay open (something it started still
 * holds it) before those leftovers are ended; and as long again before the output is cut.
 */
export const CLOSE_WAIT_MS = 2000;
/** The end of the output kept to read the runner's summary. */
const SUMMARY_CHARS = 16 * 1024;

export interface TestCommand {
  command: string;
  args: string[];
  /** The arguments reach `cmd.exe` as written: it parses its own command line. */
  verbatim?: boolean;
  /** The program the confirmation binds, by its real path. */
  runner: string;
}

/** The Python of the Microsoft Store alias only opens the Store: it is not a Python. */
const isStoreAlias = (path: string) => /[\\/]WindowsApps[\\/]python3?\.exe$/i.test(path);

/** Imports pytest with the session's folder off `sys.path`, then puts it back for the tests. */
export const PYTEST_BOOTSTRAP =
  'import sys; p = sys.path.pop(0); import pytest; sys.path.insert(0, p); ' +
  "raise SystemExit(getattr(pytest, 'console_main', pytest.main)())";

const canonical = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

/** How to start `suite`, or undefined when its runner is not installed. */
export function testCommand(
  suite: DetectedSuite,
  file: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TestCommand | undefined {
  if (suite.kind === 'npm') {
    // full path: never a cmd.exe found on PATH or in the workspace
    const shell = canonical(
      join(env.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    );
    if (!shell) return undefined;
    const line = file ? `${suite.command} ${file}` : suite.command;
    return { command: shell, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true, runner: shell };
  }
  const found = findOnPath(['python.exe', 'python3.exe', 'python'], env);
  const python = found && canonical(found);
  if (!found || !python || isStoreAlias(found) || isStoreAlias(python)) return undefined;
  return {
    command: python,
    args: ['-c', PYTEST_BOOTSTRAP, ...(file ? [file] : [])],
    runner: python,
  };
}

/**
 * Variables a run keeps from the user's environment: what Windows, Node, npm and Python need to
 * find their programs, folders and settings. Nothing else passes: no token or key the user
 * exported reaches a project's tests, so none can be printed back into the session.
 */
const KEPT = new Set([
  'ALLUSERSPROFILE',
  'APPDATA',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'COMPUTERNAME',
  'COMSPEC',
  'CONDA_DEFAULT_ENV',
  'CONDA_PREFIX',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS',
  'NVM_HOME',
  'NVM_SYMLINK',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PUBLIC',
  'PYTHONUTF8',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TZ',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'VIRTUAL_ENV',
  'WINDIR',
]);

/**
 * The environment of a run: the kept variables of the user's environment, no colors or watch
 * modes and, for an npm script, the `node_modules\.bin` folders of the session's folder and of its
 * parents first on PATH, as npm puts them.
 */
export function testEnv(
  env: NodeJS.ProcessEnv,
  root: string,
  kind: DetectedSuite['kind'],
): Record<string, string> {
  const out: Record<string, string> = {};
  let pathKey = 'Path';
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !KEPT.has(key.toUpperCase())) continue;
    if (key.toUpperCase() === 'PATH') pathKey = key;
    out[key] = value;
  }
  if (kind === 'npm') {
    const bins: string[] = [];
    for (let dir = root; ; dir = dirname(dir)) {
      bins.push(join(dir, 'node_modules', '.bin'));
      if (dirname(dir) === dir) break;
    }
    out[pathKey] = [...bins, out[pathKey] ?? ''].filter(Boolean).join(';');
  }
  return { ...out, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' };
}

const SECRET_NAME =
  /token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth/i;

/**
 * The values of the user's variables named like credentials (token, secret, password, key…) and
 * long enough to be told apart from ordinary text, longest first. A run never gets them; if its
 * output still shows one (read from a file of the project), it is masked before any event.
 */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([key, value]) => value !== undefined && value.length >= 8 && SECRET_NAME.test(key))
    .map(([, value]) => value!);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const count = (text: string, word: string) => {
  const match = new RegExp(`(\\d+)\\s+${word}`, 'i').exec(text);
  return match ? Number(match[1]) : 0;
};

/**
 * The counts of the summary line of Vitest, Jest, Mocha or pytest, from the end of the output;
 * undefined when no summary is recognized.
 */
export function readCounts(
  output: string,
): { passed: number; failed: number; skipped: number } | undefined {
  const text = output.replace(ANSI, '');
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    // Vitest "Tests  1 failed | 12 passed (13)", Jest "Tests: 1 failed, 12 passed, 13 total",
    // pytest "==== 1 failed, 12 passed, 2 skipped in 0.12s ====", Mocha "12 passing"
    const vitestOrJest = /^\s*Tests:?\s+(.*)$/.exec(line);
    const pytest = /^=+\s+(.*\b(?:passed|failed|skipped|error)\b.*)\s+in\s+[\d.]+s/.exec(line);
    const summary = vitestOrJest?.[1] ?? pytest?.[1];
    if (summary && /\d+\s+(?:passed|failed|skipped)/.test(summary))
      return {
        passed: count(summary, 'passed'),
        failed: count(summary, 'failed') + count(summary, 'errors?'),
        skipped: count(summary, 'skipped') + count(summary, 'todo'),
      };
    if (/^\s*\d+\s+passing\b/.test(line)) {
      const tail = lines.slice(i, i + 4).join('\n');
      return {
        passed: count(tail, 'passing'),
        failed: count(tail, 'failing'),
        skipped: count(tail, 'pending'),
      };
    }
  }
  return undefined;
}

export interface RunningTest {
  child: ChildProcess;
  /** Output of both streams, as it comes. */
  onOutput(listener: (text: string) => void): void;
  /** Resolves once the run is over, with its code (null: killed) and the end of its output. */
  done: Promise<{ code: number | null; tail: string; error?: Error }>;
}

export type SpawnTest = (
  command: TestCommand,
  cwd: string,
  env: Record<string, string>,
) => ChildProcess;

export const spawnTest: SpawnTest = (command, cwd, env) =>
  spawn(command.command, command.args, {
    cwd,
    env,
    windowsHide: true,
    windowsVerbatimArguments: command.verbatim === true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export interface StartTestOptions {
  spawn?: SpawnTest;
  /**
   * The run's process exited and its output is still open after `closeWaitMs`: something it
   * started holds it. Ends those processes (the run's Job Object).
   */
  onLinger?: () => void;
  closeWaitMs?: number;
}

export function startTest(
  command: TestCommand,
  cwd: string,
  env: Record<string, string>,
  options: StartTestOptions = {},
): RunningTest {
  const child = (options.spawn ?? spawnTest)(command, cwd, env);
  const wait = options.closeWaitMs ?? CLOSE_WAIT_MS;
  const listeners: ((text: string) => void)[] = [];
  let tail = '';
  const take = (chunk: Buffer | string) => {
    const text = chunk.toString();
    tail = (tail + text).slice(-SUMMARY_CHARS);
    for (const listener of listeners) listener(text);
  };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);
  const done = new Promise<{ code: number | null; tail: string; error?: Error }>((resolve) => {
    let failed: Error | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, tail, ...(failed ? { error: failed } : {}) });
    };
    child.once('error', (error) => {
      failed = error;
      // a process that never started emits no `close`
      if (child.pid === undefined) settle(null);
    });
    // the output closes once everything holding it is gone, and what the run started may outlive
    // it: the leftovers are ended after a moment, and the output cut after another
    child.once('exit', (code) => {
      timer = setTimeout(() => {
        options.onLinger?.();
        timer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(code);
        }, wait);
      }, wait);
    });
    child.once('close', (code) => settle(code));
  });
  return { child, onOutput: (listener) => listeners.push(listener), done };
}
