// The Git worktree a session works in (phase 5g.1, ADR 0021). Turns of every provider and the Git
// panel's writes exclude each other per worktree, not per workspace: two workspaces inside the same
// worktree (or the same folder reached through another path) share one key, while two linked
// worktrees of the same repository run in parallel.
import { win32 } from 'node:path';
import { readWorktree } from '../git/repository';

export interface Worktree {
  /** Canonical worktree root in lower case: the key of the turn lock. */
  key: string;
  /** The worktree folder's name, for the chat and the replay. */
  name: string;
  /** The branch checked out when the session opened; null when detached or not a repository. */
  branch: string | null;
}

/** Same key for paths that differ only in case or a trailing separator (Windows volumes). */
export function worktreeKey(path: string): string {
  const normal = win32.normalize(path);
  return (win32.parse(normal).root === normal ? normal : normal.replace(/\\+$/, '')).toLowerCase();
}

// eslint-disable-next-line no-control-regex -- control characters are what this rejects.
const PRINTABLE = /^[^\u0000-\u001f\u007f]{1,255}$/u;

/**
 * Describes the worktree holding `root` (a canonical workspace root). Outside a repository, or
 * without Git, the workspace itself is the worktree: the lock still covers it.
 */
export async function describeWorktree(
  root: string,
  read: typeof readWorktree = readWorktree,
): Promise<Worktree> {
  const found = await read(root);
  const top = found?.top ?? root;
  const name = win32.basename(top) || top;
  const branch = found?.branch;
  return {
    key: worktreeKey(top),
    name: PRINTABLE.test(name) ? name : 'workspace',
    branch: branch && PRINTABLE.test(branch) ? branch : null,
  };
}
