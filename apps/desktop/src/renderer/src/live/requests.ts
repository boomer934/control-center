// Which pending request belongs to the node selected on the Live map (phase 5i.2).
import type { ClaudePermission } from '@control-center/ipc-contract/claude';

/**
 * The request about `file` (relative, `/`-separated, as the map names it): one whose `files`,
 * published by the main from the call's own arguments, name it. Never guessed from the details,
 * where the text being written may name other files. The same spelling first; otherwise one
 * that differs only in case (Windows: the agent may write `Src/A.ts` for the node `src/a.ts`),
 * when a single request has it, since on a case-sensitive folder those may be two files.
 */
export function requestForFile(
  requests: readonly ClaudePermission[],
  file: string,
): ClaudePermission | undefined {
  const exact = requests.find((request) => request.files?.includes(file));
  if (exact) return exact;
  const lower = file.toLowerCase();
  const loose = requests.filter((request) =>
    request.files?.some((name) => name.toLowerCase() === lower),
  );
  return loose.length === 1 ? loose[0] : undefined;
}
