// The test suites of a session's folder (phase 5i.1, ADR 0025), read from the project's own files:
// the `test` and `test:*` scripts of `package.json`, and pytest when `pyproject.toml` names it.
// Both files are read only inside the folder (no link leaves it) and with a size limit.
import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { MAX_TEST_SUITES, type TestSuiteId } from '@control-center/ipc-contract';
import { readLimited } from '../claude/models';
import { resolveWorkspaceFile, type WorkspaceRoot } from '../workspace/paths';

const MAX_PROJECT_FILE_BYTES = 1024 * 1024;
const SCRIPT = /^test(?::[A-Za-z0-9._-]{1,60})?$/;
/** A script longer than this is not offered: the confirmation could not show it whole. */
const MAX_COMMAND_CHARS = 1000;

export interface DetectedSuite {
  id: TestSuiteId;
  kind: 'npm' | 'pytest';
  /** The script name (npm). */
  script?: string;
  /** What the app runs, as a person would type it. */
  label: string;
  /** What the script runs, as `package.json` writes it (npm); empty for pytest. */
  command: string;
}

/** What a confirmation is bound to: the suite and its exact command. */
export const suiteSignature = (suite: DetectedSuite): string =>
  createHash('sha256').update(`${suite.id}\0${suite.command}`).digest('hex');

async function readProjectFile(root: string, name: string): Promise<string | undefined> {
  const file = await resolveWorkspaceFile(root as WorkspaceRoot, name);
  if (!file) return undefined;
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, 'r');
    return await readLimited(handle, MAX_PROJECT_FILE_BYTES);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The `test` and `test:*` scripts of a `package.json` text, `test` first. */
export function npmSuites(text: string | undefined): DetectedSuite[] {
  if (text === undefined) return [];
  let scripts: unknown;
  try {
    scripts = (JSON.parse(text) as { scripts?: unknown } | null)?.scripts;
  } catch {
    return [];
  }
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return [];
  return Object.entries(scripts as Record<string, unknown>)
    .filter(
      (entry): entry is [string, string] =>
        SCRIPT.test(entry[0]) &&
        typeof entry[1] === 'string' &&
        entry[1].trim().length > 0 &&
        entry[1].length <= MAX_COMMAND_CHARS,
    )
    .sort(([a], [b]) => (a === 'test' ? -1 : b === 'test' ? 1 : a.localeCompare(b)))
    .map(([script, command]) => ({
      id: `npm:${script}` as TestSuiteId,
      kind: 'npm' as const,
      script,
      label: `npm run ${script}`,
      command,
    }));
}

/** pytest, when a `pyproject.toml` configures it or lists it. */
export function pytestSuite(text: string | undefined): DetectedSuite[] {
  if (text === undefined || !/^\s*\[tool\.pytest\b|\bpytest\b/m.test(text)) return [];
  return [{ id: 'pytest', kind: 'pytest', label: 'python -m pytest', command: '' }];
}

export async function detectSuites(root: string): Promise<DetectedSuite[]> {
  const [pkg, pyproject] = await Promise.all([
    readProjectFile(root, 'package.json'),
    readProjectFile(root, 'pyproject.toml'),
  ]);
  return [...npmSuites(pkg), ...pytestSuite(pyproject)].slice(0, MAX_TEST_SUITES);
}
