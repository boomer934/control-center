import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeWorktree, worktreeKey } from './worktree';

let base: string;

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'cc-worktree-')));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('worktreeKey', () => {
  it('ignores case and a trailing separator, but keeps a volume root', () => {
    expect(worktreeKey('C:\\Repo\\App\\')).toBe(worktreeKey('c:\\repo\\app'));
    expect(worktreeKey('C:/Repo/App')).toBe('c:\\repo\\app');
    expect(worktreeKey('D:\\')).toBe('d:\\');
    expect(worktreeKey('C:\\repo\\app')).not.toBe(worktreeKey('C:\\repo\\app-codex'));
  });
});

describe('describeWorktree', () => {
  it('tells two linked worktrees of one repository apart and names their branches', async () => {
    const main = join(base, 'app');
    mkdirSync(main);
    git(main, 'init', '-b', 'main');
    git(main, 'config', 'user.email', 'test@example.invalid');
    git(main, 'config', 'user.name', 'Git Test');
    git(main, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(main, 'index.ts'), 'export {};\n');
    git(main, 'add', 'index.ts');
    git(main, 'commit', '-m', 'first');
    const linked = join(base, 'app-codex');
    git(main, 'worktree', 'add', linked, '-b', 'feat/other');
    mkdirSync(join(main, 'src'));

    const first = await describeWorktree(main);
    const second = await describeWorktree(linked);
    expect(first).toEqual({ key: worktreeKey(main), name: 'app', branch: 'main' });
    expect(second).toEqual({ key: worktreeKey(linked), name: 'app-codex', branch: 'feat/other' });
    // a workspace opened on a folder of the worktree shares the worktree's lock
    expect((await describeWorktree(join(main, 'src'))).key).toBe(first.key);

    git(linked, 'checkout', '--detach');
    expect((await describeWorktree(linked)).branch).toBeNull();
  });

  it('treats a folder outside any repository as its own worktree', async () => {
    const plain = join(base, 'plain');
    mkdirSync(plain);
    // a stand-in reader: the temporary folder may sit inside a repository on a developer machine
    expect(await describeWorktree(plain, async () => null)).toEqual({
      key: worktreeKey(plain),
      name: 'plain',
      branch: null,
    });
  });

  it('drops a branch or folder name with control characters', async () => {
    const worktree = await describeWorktree('C:\\ws', async () => ({
      top: 'C:\\w\u0007s',
      branch: 'evil\nname',
    }));
    expect(worktree).toEqual({ key: 'c:\\w\u0007s', name: 'workspace', branch: null });
  });
});
