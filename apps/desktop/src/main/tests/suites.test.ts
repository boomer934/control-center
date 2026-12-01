import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { testSuiteDialog } from './dialogs';
import { readCounts, testCommand, testEnv } from './runner';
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
    expect(suiteSignature(npm!)).toMatch(/^[0-9a-f]{64}$/);
    expect(suiteSignature({ ...npm!, command: 'vitest; curl evil' })).not.toBe(
      suiteSignature(npm!),
    );
    expect(await detectSuites(join(root, 'missing'))).toEqual([]);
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

  it('runs npm scripts through npm-cli.js with Node and pytest with Python, never a shell', async () => {
    const bin = await temp();
    await writeFile(join(bin, 'node.exe'), '');
    await writeFile(join(bin, 'npm.cmd'), '');
    const env = { Path: bin };
    const npm = {
      id: 'npm:test' as const,
      kind: 'npm' as const,
      script: 'test',
      label: '',
      command: '',
    };
    // npm without its package next to the shim: not usable
    expect(testCommand(npm, undefined, env)).toBeUndefined();
    const cli = join(bin, 'node_modules', 'npm', 'bin');
    await (await import('node:fs/promises')).mkdir(cli, { recursive: true });
    await writeFile(join(cli, 'npm-cli.js'), '');
    expect(testCommand(npm, 'src/a.test.ts', env)).toEqual({
      command: join(bin, 'node.exe'),
      args: [join(cli, 'npm-cli.js'), 'run', 'test', '--', 'src/a.test.ts'],
    });
    const pytest = { id: 'pytest' as const, kind: 'pytest' as const, label: '', command: '' };
    expect(testCommand(pytest, undefined, env)).toBeUndefined();
    const store = join(await temp(), 'Microsoft', 'WindowsApps');
    await (await import('node:fs/promises')).mkdir(store, { recursive: true });
    await writeFile(join(store, 'python.exe'), '');
    expect(testCommand(pytest, undefined, { Path: store })).toBeUndefined();
    await writeFile(join(bin, 'python.exe'), '');
    expect(testCommand(pytest, 'tests/test_a.py', env)).toEqual({
      command: join(bin, 'python.exe'),
      args: ['-m', 'pytest', 'tests/test_a.py'],
    });
  });

  it('drops the app variables and turns off colors and watch modes', () => {
    const env = testEnv({
      Path: 'x',
      ELECTRON_RUN_AS_NODE: '1',
      CC_E2E_CONFIRM: 'accept',
      TOKEN: 't',
    });
    expect(env).toEqual({ Path: 'x', TOKEN: 't', CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' });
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
    });
    expect(dialog).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Allow suite'] });
    expect(dialog.detail).toContain('vitest');
    expect(dialog.message).toContain('repo-codex');
  });
});
