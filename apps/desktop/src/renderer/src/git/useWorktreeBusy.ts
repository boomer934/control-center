import { useEffect, useState } from 'react';
import type { AgentChat } from '../chat/useAgentChat';

export function useWorktreeBusy(
  workspaceId: string | undefined,
  claude: AgentChat,
  codex: AgentChat,
) {
  const [checked, setChecked] = useState<{ workspaceId: string; busy: boolean }>();
  const claudePending = claude.pendingWorkspaces;
  const codexPending = codex.pendingWorkspaces;
  // Stream content can change several times per second. Refresh on turn/action transitions only.
  const runningIds = [...claude.sessions, ...codex.sessions]
    .filter((session) => session.running)
    .map((session) => session.identity.id)
    .join(',');

  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    const update = (busy: boolean) => {
      if (active) setChecked({ workspaceId, busy });
    };
    void window.api.git.worktreeBusy({ workspaceId }).then(update, () => update(false));
    return () => {
      active = false;
    };
  }, [workspaceId, runningIds, claudePending, codexPending]);

  return (
    claude.status === 'running' ||
    claude.pending ||
    codex.status === 'running' ||
    codex.pending ||
    (checked?.workspaceId === workspaceId && checked?.busy === true)
  );
}
