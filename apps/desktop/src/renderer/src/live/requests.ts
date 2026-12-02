// Which pending request belongs to the node selected on the Live map (phase 5i.2).
import type { ClaudePermission } from '@control-center/ipc-contract/claude';

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The request about `file` (relative, `/`-separated): the file an editable request names, or a
 * read-only one whose details mention it as a whole path (`src/a.ts`, not `src/a.tsx`).
 */
export function requestForFile(
  requests: readonly ClaudePermission[],
  file: string,
): ClaudePermission | undefined {
  // the details are cleaned: the session root shows as `.`, so a file of the root is `./file`
  const named = new RegExp(`(?:^|[\\s"'(=:])(?:\\./)?${escapeRegExp(file)}(?:$|[\\s"'),:])`);
  return requests.find((request) =>
    request.editable && 'path' in request.editable
      ? request.editable.path === file
      : named.test(request.details.replaceAll('\\\\', '/').replaceAll('\\', '/')),
  );
}
