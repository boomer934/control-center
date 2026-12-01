// How a confirmed suite runs (phase 5i.1, ADR 0025): without a shell from the app, in the session's
// folder, in a Job Object of its own (ADR 0022), with the user's environment minus the app's
// variables (as the terminal), with a time limit. npm scripts run through `npm-cli.js` with the Node
// found on PATH: `npm.cmd` cannot start without a shell. npm itself runs the script through the
// system shell, which is why the file a run is limited to is a plain path (`TestFileSchema`).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findOnPath } from '../claude/cli';
import { terminalEnv } from '../terminal/env';
import type { DetectedSuite } from './suites';

/** A run past this is stopped and ends as `timeout`. */
export const TEST_TIMEOUT_MS = 15 * 60_000;
/** The end of the output kept to read the runner's summary. */
const SUMMARY_CHARS = 16 * 1024;

export interface TestCommand {
  command: string;
  args: string[];
}

/** The Python of the Microsoft Store alias only opens the Store: it is not a Python. */
const isStoreAlias = (path: string) => /[\\/]WindowsApps[\\/]python3?\.exe$/i.test(path);

/** How to start `suite` without a shell, or undefined when its runner is not installed. */
export function testCommand(
  suite: DetectedSuite,
  file: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TestCommand | undefined {
  if (suite.kind === 'npm') {
    const node = findOnPath(['node.exe', 'node'], env);
    const npm = findOnPath(['npm.cmd', 'npm'], env);
    if (!node || !npm) return undefined;
    const cli = join(dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!existsSync(cli)) return undefined;
    return {
      command: node,
      args: [cli, 'run', suite.script!, ...(file ? ['--', file] : [])],
    };
  }
  const python = findOnPath(['python.exe', 'python3.exe', 'python'], env);
  if (!python || isStoreAlias(python)) return undefined;
  return { command: python, args: ['-m', 'pytest', ...(file ? [file] : [])] };
}

/** The environment of a run: the user's, without the app's, and no colors or watch modes. */
export function testEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return { ...terminalEnv(env), CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' };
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
  /** Resolves once the process exited, with its code (null: killed) and the end of its output. */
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
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export function startTest(
  command: TestCommand,
  cwd: string,
  env: Record<string, string>,
  spawnFn: SpawnTest = spawnTest,
): RunningTest {
  const child = spawnFn(command, cwd, env);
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
    child.once('error', (error) => {
      failed = error;
      // a process that never started emits no `close`
      if (child.pid === undefined) resolve({ code: null, tail, error });
    });
    child.once('close', (code) => resolve({ code, tail, ...(failed ? { error: failed } : {}) }));
  });
  return { child, onOutput: (listener) => listeners.push(listener), done };
}
