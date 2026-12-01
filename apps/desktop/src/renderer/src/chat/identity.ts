import type { ClaudeWorktree } from '@control-center/ipc-contract/claude';

export type ChatProvider = 'claude' | 'codex';
export const providerName = { claude: 'Claude', codex: 'Codex' } as const;

export interface SessionIdentity {
  id: string;
  workspaceId: string;
  workspaceName?: string;
  provider: ChatProvider;
  worktree?: ClaudeWorktree;
}

export function worktreeLabel({ name, branch }: ClaudeWorktree): string {
  return branch ? `${name} · ${branch}` : name;
}
