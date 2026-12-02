// Which pending request belongs to the node selected on the Live map (phase 5i.2).
import type { ClaudePermission } from '@control-center/ipc-contract/claude';

/**
 * The request about `file` (relative, `/`-separated, as the map names it): one whose `files`,
 * published by the main from the call's own arguments, name it. Never guessed from the details,
 * where the text being written may name other files.
 */
export function requestForFile(
  requests: readonly ClaudePermission[],
  file: string,
): ClaudePermission | undefined {
  return requests.find((request) => request.files?.includes(file));
}
