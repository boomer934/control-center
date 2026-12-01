import { realpathSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { testSuiteDialog } from './dialogs';
import { PYTEST_BOOTSTRAP, readCounts, secretValues, testCommand, testEnv } from './runner';
import { createTestSuiteStore } from './store';
import { detectSuites, npmSuites, pytestSuite, suiteSignature } from './suites';

const dirs: string[] = [];
const temp = async () => {
  // a workspace root is canonical: CI's temp folder is a short 8.3 path
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cc-tests-')));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('test suites', () => {
  it('offers the test and test:* scripts, test first, and nothing else', () => {
    const suites = npmSuites(
      JSON.stringify({
        scripts: {
          build: 'tsc',
          'test:unit': 'vitest run',
          test: 'vitest run && playwright test',
          'test:e 2e': 'nope',
          'test:empty': ' ',
          pretest: 'echo',
          'test:long': 'x'.repeat(1001),
          'test:obj': { cmd: 'x' },
        },
      }),
    );
    expect(suites.map((suite) => [suite.id, suite.label, suite.command])).toEqual([
      ['npm:test', 'npm run test', 'vitest run && playwright test'],
      ['npm:test:unit', 'npm run test:unit', 'vitest run'],
    ]);
    expect(npmSuites('{not json')).toEqual([]);
    expect(npmSuites(JSON.stringify({ scripts: ['test'] }))).toEqual([]);
    expect(npmSuites(undefined)).toEqual([]);
  });

  it('finds pytest in pyproject.toml', () => {
    expect(pytestSuite('[tool.pytest.ini_options]\naddopts = "-q"')).toHaveLength(1);
    expect(pytestSuite('[project.optional-dependencies]\ndev = ["pytest>=8"]')).toHaveLength(1);
    expect(pytestSuite('[project]\nname = "x"')).toEqual([]);
  });

  it('reads both files of the folder and binds a confirmation to the exact command', async () => {
    const root = await temp();
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    await writeFile(join(root, 'pyproject.toml'), '[tool.pytest.ini_options]\n');
    const suites = await detectSuites(root);
    expect(suites.map((suite) => suite.id)).toEqual(['npm:test', 'pytest']);
    const [npm] = suites;
    const shell = 'C:\\cmd.exe';
    expect(suiteSignature(npm!, shell)).toMatch(/^[0-9a-f]{64}$/);
    expect(suiteSignature({ ...npm!, command: 'vitest; curl evil' }, shell)).not.toBe(
      suiteSignature(npm!, shell),
    );
    expect(suiteSignature(npm!, 'C:\\other\\cmd.exe')).not.toBe(suiteSignature(npm!, shell));
    expect(await detectSuites(join(root, 'missing'))).toEqual([]);
  });

  it('reads no manifest through a hard link or a symbolic link', async () => {
    const root = await temp();
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'sub', 'other.json'), JSON.stringify({ scripts: { test: 'x' } }));
    await link(join(root, 'sub', 'other.json'), join(root, 'package.json'));
    expect(await detectSuites(root)).toEqual([]);
    await rm(join(root, 'package.json'));
    try {
      await symlink(join(root, 'sub', 'other.json'), join(root, 'package.json'), 'file');
    } catch {
      return; // creating symbolic links needs a right this account may not have
    }
    expect(await detectSuites(root)).toEqual([]);
  });
});

describe('test runner', () => {
  it('reads the summary of Vitest, Jest, pytest and Mocha', () => {
    expect(
      readCounts('\u001b[31m Tests  2 failed | 10 passed | 1 skipped (13)\u001b[0m\n'),
    ).toEqual({ passed: 10, failed: 2, skipped: 1 });
    expect(readCounts('Tests:       1 failed, 4 passed, 5 total\n')).toEqual({
      passed: 4,
      failed: 1,
      skipped: 0,
    });
    expect(readCounts('===== 1 failed, 3 passed, 2 skipped in 0.42s =====')).toEqual({
      passed: 3,
      failed: 1,
      skipped: 2,
    });
    expect(readCounts('  7 passing (20ms)\n  1 failing\n')).toEqual({
      passed: 7,
      failed: 1,
      skipped: 0,
    });
    expect(readCounts('Done in 2s')).toBeUndefined();
  });

  it('runs the approved npm command itself with the system cmd.exe, and pytest with Python', async () => {
    const npm = {
      id: 'npm:test' as const,
      kind: 'npm' as const,
      script: 'test',
      label: '',
      command: 'vitest run',
    };
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const shell = realpathSync.native(join(systemRoot, 'System32', 'cmd.exe'));
    expect(testCommand(npm, 'src/a.test.ts', { SystemRoot: systemRoot })).toEqual({
      command: shell,
      args: ['/d', '/s', '/c', '"vitest run src/a.test.ts"'],
      verbatim: true,
      runner: shell,
    });
    // never a cmd.exe of another folder
    expect(testCommand(npm, undefined, { SystemRoot: await temp() })).toBeUndefined();
    const bin = await temp();
    const env = { Path: bin };
    const pytest = { id: 'pytest' as const, kind: 'pytest' as const, label: '', command: '' };
    expect(testCommand(pytest, undefined, env)).toBeUndefined();
    const store = join(await temp(), 'Microsoft', 'WindowsApps');
    await mkdir(store, { recursive: true });
    await writeFile(join(store, 'python.exe'), '');
    expect(testCommand(pytest, undefined, { Path: store })).toBeUndefined();
    await writeFile(join(bin, 'python.exe'), '');
    expect(testCommand(pytest, 'tests/test_a.py', env)).toEqual({
      command: join(bin, 'python.exe'),
      args: ['-c', PYTEST_BOOTSTRAP, 'tests/test_a.py'],
      runner: join(bin, 'python.exe'),
    });
  });

  it('keeps only the variables runners need, with node_modules\\.bin first for npm', () => {
    const user = {
      Path: 'x',
      SystemRoot: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      CC_E2E_CONFIRM: 'accept',
      GITHUB_TOKEN: 't',
      AWS_SECRET_ACCESS_KEY: 'k',
    };
    const plain = { SystemRoot: 'C:\\Windows', CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' };
    expect(testEnv(user, 'C:\\a\\b', 'pytest')).toEqual({ Path: 'x', ...plain });
    expect(testEnv(user, 'C:\\a\\b', 'npm')).toEqual({
      Path: 'C:\\a\\b\\node_modules\\.bin;C:\\a\\node_modules\\.bin;C:\\node_modules\\.bin;x',
      ...plain,
    });
  });

  it('knows the values of credential variables, longest first', () => {
    // values built at run time: a literal next to a credential name reads as a leak to scanners
    const long = 'x'.repeat(16);
    const shorter = 'y'.repeat(10);
    const names = ['GITHUB', 'DB', 'API'].map(
      (part, n) => `${part}_${['TOKEN', 'PASSWORD', 'KEY'][n]}`,
    );
    expect(
      secretValues({
        [names[0]!]: shorter,
        [names[1]!]: long,
        NAME: 'z'.repeat(10),
        [names[2]!]: 'short',
      }),
    ).toEqual([long, shorter]);
  });
});

describe('confirmations', () => {
  it('stores signatures per workspace and reads a broken file as nothing confirmed', async () => {
    const dir = await temp();
    const ws = 'a'.repeat(64);
    const store = createTestSuiteStore(dir);
    expect(await store.get(ws)).toEqual({});
    expect(await store.confirm(ws, 'npm:test', 'b'.repeat(64))).toBe(true);
    expect(await createTestSuiteStore(dir).get(ws)).toEqual({ 'npm:test': 'b'.repeat(64) });
    expect(await createTestSuiteStore(dir).get('c'.repeat(64))).toEqual({});
    await writeFile(join(dir, 'test-suites.json'), '{"v":2}');
    expect(await createTestSuiteStore(dir).get(ws)).toEqual({});
  });

  it('never writes more than it reads back: the oldest workspaces go first', async () => {
    const dir = await temp();
    const file = join(dir, 'test-suites.json');
    const id = (n: number) => n.toString(16).padStart(64, '0');
    const suite = (n: number) => `npm:test:${'s'.repeat(60)}${n}`;
    const full = Object.fromEntries(
      Array.from({ length: 40 }, (_, n) => [suite(n), 'b'.repeat(64)]),
    );
    // a file just under the limit, that read() still reads
    const text = (count: number) =>
      `${JSON.stringify({ v: 1, workspaces: Object.fromEntries(Array.from({ length: count }, (_, n) => [id(n), full])) })}\n`;
    let count = 1;
    while (Buffer.byteLength(text(count + 1)) <= 512 * 1024) count++;
    await writeFile(file, text(count));
    expect((await stat(file)).size).toBeLessThanOrEqual(512 * 1024);
    const store = createTestSuiteStore(dir);
    expect(Object.keys(await store.get(id(0)))).toHaveLength(40);
    for (let n = 0; n < 40; n++)
      expect(await store.confirm(id(500), suite(n), 'c'.repeat(64))).toBe(true);
    expect((await stat(file)).size).toBeLessThanOrEqual(512 * 1024);
    const reopened = createTestSuiteStore(dir);
    expect(Object.keys(await reopened.get(id(500)))).toHaveLength(40);
    expect(await reopened.get(id(0))).toEqual({});
    expect(Object.keys(await reopened.get(id(count - 1)))).toHaveLength(40);
    expect(JSON.parse(await readFile(file, 'utf8')).v).toBe(1);
  });

  it('asks with Cancel as the default and shows the command', () => {
    const dialog = testSuiteDialog({
      suite: {
        id: 'npm:test',
        kind: 'npm',
        script: 'test',
        label: 'npm run test',
        command: 'vitest',
      },
      worktree: 'repo-codex',
      runner: 'C:\\Windows\\System32\\cmd.exe',
    });
    expect(dialog).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Allow suite'] });
    expect(dialog.detail).toContain('vitest');
    expect(dialog.detail).toContain('C:\\Windows\\System32\\cmd.exe');
    expect(dialog.detail).toContain('"pre" and "post" scripts do not run');
    expect(dialog.message).toContain('repo-codex');
  });
});
