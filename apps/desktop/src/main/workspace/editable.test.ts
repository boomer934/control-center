// What an agent may write without asking under Accept edits (phase 5j.1, ADR 0023): inside the
// session's root, existing or not, reached without any link. Real folders, junctions and hard
// links on the disk, as Codex would meet them.
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fileOfRoot,
  resolveEditablePath,
  resolveEditableTarget,
  type WorkspaceRoot,
} from './paths';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10 });
});
function tempRoot(): WorkspaceRoot {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-edit-')));
  dirs.push(dir);
  return dir as WorkspaceRoot;
}

describe('resolveEditablePath', () => {
  it('accepts new and existing regular files inside the root', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'a');
    await expect(resolveEditablePath(root, 'src/a.ts')).resolves.toBe(join(root, 'src', 'a.ts'));
    await expect(resolveEditablePath(root, join(root, 'src', 'a.ts'))).resolves.toBe(
      join(root, 'src', 'a.ts'),
    );
    // created by the edit, folders included
    await expect(resolveEditablePath(root, 'src/new/b.ts')).resolves.toBe(
      join(root, 'src', 'new', 'b.ts'),
    );
  });

  it.each([
    ['the root itself', '.'],
    ['a parent', '../x.ts'],
    ['a climb back out', 'src/../../x.ts'],
    ['another drive', 'Z:\\x.ts'],
    ['an alternate data stream', 'a.ts:hidden'],
    ['a device name', 'src/con.ts'],
    ['a trailing dot', 'src/a.ts.'],
    ['a device path', '\\\\?\\C:\\x.ts'],
  ])('refuses %s', async (_name, input) => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    await expect(resolveEditablePath(root, input)).resolves.toBeNull();
  });

  it.each([
    ['a Git hook', '.git/hooks/pre-commit'],
    ['Git metadata in a sub-folder', 'vendor/lib/.GIT/config'],
    ['the submodule list', '.gitmodules'],
    ['Git attributes', 'src/.gitattributes'],
    ['a hook manager', '.husky/pre-push'],
    ['an editor task', '.vscode/tasks.json'],
    ['agent configuration', '.codex/config.toml'],
    ['agent skills', '.agents/skills/x/SKILL.md'],
    ['Claude settings', '.claude/settings.json'],
    ['an MCP server list', '.mcp.json'],
  ])('refuses %s, which runs or configures code', async (_name, input) => {
    const root = tempRoot();
    await expect(resolveEditablePath(root, input)).resolves.toBeNull();
  });

  it('refuses an absolute path whose root differs only in case', async () => {
    const root = tempRoot();
    const other = root.replace(/cc-edit-/, 'CC-EDIT-');
    await expect(resolveEditablePath(root, join(other, 'a.ts'))).resolves.toBeNull();
    await expect(resolveEditablePath(root, join(root, 'a.ts'))).resolves.toBe(join(root, 'a.ts'));
  });

  it('refuses a path through a junction, even to a folder inside the root', async () => {
    const root = tempRoot();
    const outside = tempRoot();
    mkdirSync(join(root, 'inner'));
    symlinkSync(outside, join(root, 'out'), 'junction');
    symlinkSync(join(root, 'inner'), join(root, 'alias'), 'junction');
    await expect(resolveEditablePath(root, 'out/x.ts')).resolves.toBeNull();
    await expect(resolveEditablePath(root, 'alias/x.ts')).resolves.toBeNull();
    await expect(resolveEditablePath(root, 'out')).resolves.toBeNull();
  });

  it('refuses a file with another hard link, which may live outside the root', async () => {
    const root = tempRoot();
    const outside = tempRoot();
    writeFileSync(join(outside, 'secret.txt'), 's');
    linkSync(join(outside, 'secret.txt'), join(root, 'linked.txt'));
    await expect(resolveEditablePath(root, 'linked.txt')).resolves.toBeNull();
  });

  it('refuses a folder where a file is expected, and a file in the middle of a path', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'dir'));
    writeFileSync(join(root, 'file.ts'), 'f');
    await expect(resolveEditablePath(root, 'dir')).resolves.toBeNull();
    await expect(resolveEditablePath(root, 'file.ts/x.ts')).resolves.toBeNull();
  });

  it('refuses a symbolic link, and anything the file system will not tell', async () => {
    const root = tempRoot();
    const link = {
      lstat: async () => ({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        isFile: () => true,
        nlink: 1,
      }),
      realpath: async (p: string) => p,
    };
    await expect(resolveEditablePath(root, 'a.ts', link)).resolves.toBeNull();
    const folder = {
      isSymbolicLink: () => false,
      isDirectory: () => true,
      isFile: () => false,
      nlink: 1,
    };
    // the root reads fine each time: what fails is the path under it
    const denied = {
      lstat: async (p: string) => {
        if (p === root) return folder;
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      realpath: async (p: string) => p,
    };
    await expect(resolveEditablePath(root, 'a.ts', denied)).resolves.toBeNull();
    // an alias the canonical path does not keep (8.3 name, other reparse point)
    const canonical: string[] = [];
    const aliased = (real: (p: string) => string) => ({
      lstat: async (p: string) => {
        if (p === root) return folder;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      realpath: async (p: string) => {
        canonical.push(p);
        return real(p);
      },
    });
    await expect(
      resolveEditablePath(
        root,
        'a.ts',
        aliased(() => 'C:\\Elsewhere'),
      ),
    ).resolves.toBeNull();
    // the refusal came from the canonical path of the deepest existing folder, the root
    expect(canonical).toEqual([root]);
    await expect(
      resolveEditablePath(
        root,
        'a.ts',
        aliased((p) => p),
      ),
    ).resolves.toBe(join(root, 'a.ts'));
  });
});

describe('resolveEditableTarget', () => {
  it('names the same file the same way, and a replaced or new one another way', async () => {
    const root = tempRoot();
    const file = join(root, 'a.ts');
    const missing = await resolveEditableTarget(root, 'a.ts');
    expect(missing?.path).toBe(file);
    writeFileSync(file, 'one');
    const created = await resolveEditableTarget(root, 'a.ts');
    expect(created?.identity).not.toBe(missing?.identity);
    // read again untouched: the same identity
    expect((await resolveEditableTarget(root, 'a.ts'))?.identity).toBe(created?.identity);
    // a file beside it changes the folder's times, not the identity
    writeFileSync(join(root, 'c.ts'), 'beside');
    expect((await resolveEditableTarget(root, 'a.ts'))?.identity).toBe(created?.identity);
    // written meanwhile: no longer the file confirmed
    writeFileSync(file, 'two, longer');
    const rewritten = await resolveEditableTarget(root, 'a.ts');
    expect(rewritten?.identity).not.toBe(created?.identity);
    writeFileSync(join(root, 'b.ts'), 'three');
    rmSync(file);
    linkSync(join(root, 'b.ts'), file);
    rmSync(join(root, 'b.ts')); // another file now at the same path, with a single link
    expect((await resolveEditableTarget(root, 'a.ts'))?.identity).not.toBe(rewritten?.identity);
  });

  it('tells a folder replaced on the way, even with the same file in it', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'one');
    const before = await resolveEditableTarget(root, 'src/a.ts');
    renameSync(join(root, 'src'), join(root, 'old'));
    mkdirSync(join(root, 'src'));
    renameSync(join(root, 'old', 'a.ts'), join(root, 'src', 'a.ts'));
    const after = await resolveEditableTarget(root, 'src/a.ts');
    expect(after?.path).toBe(before?.path);
    expect(after?.identity).not.toBe(before?.identity);
  });
});

describe('fileOfRoot', () => {
  it('names files inside the root with its exact case only', () => {
    expect(fileOfRoot('C:\\ws', 'C:\\ws\\src\\a.ts')).toBe('src/a.ts');
    expect(fileOfRoot('C:\\ws', 'src/a.ts')).toBe('src/a.ts');
    expect(fileOfRoot('C:\\ws', 'C:\\WS\\a.ts')).toBeUndefined();
    expect(fileOfRoot('C:\\ws', 'C:\\ws-other\\a.ts')).toBeUndefined();
    expect(fileOfRoot('C:\\ws', '..\\a.ts')).toBeUndefined();
    expect(fileOfRoot('C:\\ws', 'C:\\ws')).toBeUndefined();
    expect(fileOfRoot('C:\\ws', 'C:\\ws\\..foo.ts')).toBe('..foo.ts');
  });
});
