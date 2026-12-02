// Which pending request belongs to the node selected on the Live map (phase 5i.2).
import type { ClaudePermission } from '@control-center/ipc-contract/claude';

/**
 * The request about `file` (relative, `/`-separated, as the map names it): one whose `files`,
 * published by the main from the call's own arguments, name it with the same spelling. Never
 * guessed from the details, where the text being written may name other files, and never by a
 * spelling that differs only in case: on a case-sensitive folder `src/A.ts` and `src/a.ts` are
 * two files, and the renderer cannot tell which kind of folder it is. The node waiting on a
 * call is named from that call's own path, so its spelling is the one the main publishes.
 */
export function requestForFile(
  requests: readonly ClaudePermission[],
  file: string,
): ClaudePermission | undefined {
  return requests.find((request) => request.files?.includes(file));
}
