import { lstat, realpath, stat } from 'node:fs/promises';
import { win32 as path } from 'node:path';

declare const canonicalRoot: unique symbol;
export type WorkspaceRoot = string & { readonly [canonicalRoot]: true };

interface WorkspaceFs {
  realpath(path: string): Promise<string>;
  isDirectory(path: string): Promise<boolean>;
  isFile(path: string): Promise<boolean>;
  sameDirectory(first: string, second: string): Promise<boolean>;
}

const nodeFs: WorkspaceFs = {
  realpath,
  isDirectory: async (file) => (await stat(file)).isDirectory(),
  isFile: async (file) => (await stat(file)).isFile(),
  async sameDirectory(first, second) {
    const [left, right] = await Promise.all([
      lstat(first, { bigint: true }),
      lstat(second, { bigint: true }),
    ]);
    return (
      left.isDirectory() &&
      right.isDirectory() &&
      left.ino !== 0n &&
      left.ino === right.ino &&
      left.dev === right.dev
    );
  },
};

const DRIVE_ROOT = /^[a-z]:\\/i;
const UNC_ROOT = /^\\\\([^\\]+)\\([^\\]+)(?:\\|$)/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:[. ]|$)/i;
// eslint-disable-next-line no-control-regex -- Win32 also reserves ASCII control characters.
const INVALID_FILENAME_CHARS = /[<>:"|?*\u0000-\u001f]/u;

export function isPlainSegment(segment: string): boolean {
  return (
    !INVALID_FILENAME_CHARS.test(segment) && !/[. ]$/.test(segment) && !DEVICE_NAME.test(segment)
  );
}

/** Accept normal drive, UNC and relative paths. Reject ambiguous Win32 aliases before I/O. */
function parsePath(input: string): { value: string; absolute: boolean } | null {
  if (!input) return null;
  const value = input.replaceAll('/', '\\');
  const drive = DRIVE_ROOT.test(value);
  const unc = UNC_ROOT.exec(value);
  if (unc && !unc.slice(1).every(isPlainSegment)) return null;
  if (value.startsWith('\\') && !unc) return null;

  const volumeLength = drive ? 3 : (unc?.[0].length ?? 0);
  const segments = value.slice(volumeLength).split('\\');
  if (segments.some((segment) => segment !== '.' && segment !== '..' && !isPlainSegment(segment))) {
    return null;
  }
  return { value, absolute: drive || unc !== null };
}

function absolutePath(input: string): string | null {
  const parsed = parsePath(input);
  return parsed?.absolute ? path.resolve(parsed.value) : null;
}

/** Call for a folder chosen in the native dialog before making it an active workspace. */
export async function resolveWorkspaceRoot(
  selected: string,
  fs: WorkspaceFs = nodeFs,
): Promise<WorkspaceRoot | null> {
  const directory = absolutePath(selected);
  if (!directory) return null;

  try {
    const canonical = absolutePath(await fs.realpath(directory));
    return canonical && (await fs.isDirectory(canonical)) ? (canonical as WorkspaceRoot) : null;
  } catch {
    return null;
  }
}

function relativeChild(root: string, candidate: string): string | null {
  const relative = path.relative(root, candidate);
  if (!relative || relative === '..' || relative.startsWith('..\\') || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

async function isCanonicalChild(
  root: WorkspaceRoot,
  file: string,
  fs: WorkspaceFs,
): Promise<boolean> {
  const relative = relativeChild(root, file);
  if (!relative) return false;

  const prefix = root.endsWith('\\') ? root : root + '\\';
  if (file.startsWith(prefix)) return true;

  // realpath can preserve case. Compare directory identities before accepting a case alias
  // so a different case-sensitive sibling is still outside the workspace.
  const ancestor = relative.split('\\').reduce((directory) => path.dirname(directory), file);
  return fs.sameDirectory(root, ancestor);
}

/** Return only an existing, regular file whose canonical path is inside the selected root. */
export async function resolveWorkspaceFile(
  root: WorkspaceRoot,
  input: string,
  fs: WorkspaceFs = nodeFs,
): Promise<string | null> {
  const parsed = parsePath(input);
  if (!parsed) return null;
  const candidate = path.resolve(root, parsed.value);
  if (!relativeChild(root, candidate)) return null;

  try {
    const canonical = absolutePath(await fs.realpath(candidate));
    if (
      !canonical ||
      !(await isCanonicalChild(root, canonical, fs)) ||
      !(await fs.isFile(canonical))
    ) {
      return null;
    }
    return canonical;
  } catch {
    return null;
  }
}

/**
 * What `resolveEditablePath` reads of the file system: no write, no follow of a link. `dev`,
 * `ino` and `birthtimeMs` name a file or folder itself (`resolveEditableTarget`): one replaced
 * at the same path has others; `size`, `mtimeMs` and `ctimeMs` also tell a file whose index a
 * file system reuses (FAT) from the one confirmed.
 */
export interface EditableFs {
  lstat(path: string): Promise<{
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
    nlink: number | bigint;
    dev?: number | bigint;
    ino?: number | bigint;
    birthtimeMs?: number | bigint;
    size?: number | bigint;
    mtimeMs?: number | bigint;
    ctimeMs?: number | bigint;
  }>;
  realpath(path: string): Promise<string>;
}

// bigint: a file index on NTFS can exceed 2^53, and two files would then share a number
const editableFs: EditableFs = { lstat: (file) => lstat(file, { bigint: true }), realpath };

/**
 * Names an agent never writes without asking, at any depth: what Git, a hook manager, an editor or
 * an agent runs or reads as configuration (a Git hook, a filter, an MCP server, a task), not
 * source. An edit there could run code outside any review, so Accept edits leaves it to the user.
 */
const PROTECTED_NAMES = new Set([
  '.git',
  '.gitmodules',
  '.gitattributes',
  '.husky',
  '.vscode',
  '.codex',
  '.agents',
  '.claude',
  '.mcp.json',
]);

const isMissing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * A path an agent may write without asking (phase 5j.1, ADR 0023): inside `root`, existing or
 * not, and reached without any link. Every existing component from the root down is read with
 * `lstat` and must not be a symbolic link or a junction; the deepest existing one must also have
 * a canonical path equal to its lexical one (no other reparse point, 8.3 alias or case alias), and
 * an existing file must be a regular file with a single link (a hard link could reach outside).
 * Null when any of this fails or cannot be read: the caller then asks the user.
 */
export async function resolveEditablePath(
  root: WorkspaceRoot,
  input: string,
  fs: EditableFs = editableFs,
): Promise<string | null> {
  return (await resolveEditableTarget(root, input, fs))?.path ?? null;
}

/**
 * `resolveEditablePath` with the identity of what the write will land on: the root and every
 * existing folder down to the file (device, file index, creation time), then the file when it
 * exists, with its size and its modification and change times too. Two calls on the same path
 * give the same identity only if the same folders and the same, unchanged file are still there:
 * a folder or file replaced, created or removed in between gives another, so a confirmation
 * cannot be reused for a different file (phase 5i.2, ADR 0026). A folder's times are left out:
 * they change whenever anything is added beside the file. Residual: a file system that reuses
 * file indexes (FAT) and a file replaced with the same index, creation time, size and times.
 */
export async function resolveEditableTarget(
  root: WorkspaceRoot,
  input: string,
  fs: EditableFs = editableFs,
): Promise<{ path: string; identity: string } | null> {
  const parsed = parsePath(input);
  if (!parsed) return null;
  const candidate = path.resolve(root, parsed.value);
  const relative = relativeChild(root, candidate);
  // `path.relative` ignores case: on a case-sensitive folder `C:\WS` is not `C:\ws`, so the
  // checks below would read another folder than the one written. The prefix must be exact.
  if (!relative || candidate !== path.join(root, relative)) return null;
  const segments = relative.split('\\');
  if (segments.some((segment) => PROTECTED_NAMES.has(segment.toLowerCase()))) return null;
  let current: string = root;
  let deepest: string = root;
  const folder = (info: Awaited<ReturnType<EditableFs['lstat']>>) =>
    [info.dev, info.ino, info.birthtimeMs].map(String).join(':');
  const rootInfo = await fs.lstat(root).catch(() => null);
  if (!rootInfo) return null;
  const parts = [folder(rootInfo)];
  try {
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      let info: Awaited<ReturnType<EditableFs['lstat']>>;
      try {
        info = await fs.lstat(current);
      } catch (error) {
        if (isMissing(error)) break; // the rest is created by the edit
        throw error;
      }
      if (info.isSymbolicLink()) return null;
      const last = index === segments.length - 1;
      if (last ? !info.isFile() || info.nlink > 1 : !info.isDirectory()) return null;
      deepest = current;
      parts.push(
        last
          ? `file:${[folder(info), info.size, info.mtimeMs, info.ctimeMs].map(String).join(':')}`
          : folder(info),
      );
    }
    const canonical = await fs.realpath(deepest);
    if (canonical.toLowerCase() !== deepest.toLowerCase()) return null;
    return { path: candidate, identity: [deepest, ...parts].join('|') };
  } catch {
    return null;
  }
}

/**
 * The file `raw` names inside `root`, relative and `/`-separated as the map names it, when it is
 * lexically inside the root with the root's exact case: on a case-sensitive folder `C:\WS\a.ts`
 * is not in `C:\ws`. Undefined for the root itself or anything outside it. Lexical only: what the
 * Live inspector needs to find a file node's request (phase 5i.2), never a check before a write.
 */
export function fileOfRoot(root: string, raw: string): string | undefined {
  const absolute = path.resolve(root, raw);
  const relative = path.relative(root, absolute);
  if (!relative || relative === '..' || relative.startsWith('..\\') || path.isAbsolute(relative))
    return undefined;
  if (absolute !== path.join(root, relative)) return undefined;
  return relative.split('\\').join('/');
}
