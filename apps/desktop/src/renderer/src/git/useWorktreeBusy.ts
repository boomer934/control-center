import { useEffect, useState } from 'react';
import type { AgentChat } from '../chat/useAgentChat';

const REFRESH_MS = 1_000;

export function useWorktreeBusy(
  workspaceId: string | undefined,
  claude: AgentChat,
  codex: AgentChat,
) {
  const [checked, setChecked] = useState<{ workspaceId: string; busy: boolean }>();
  const claudePending = claude.pendingWorkspaces;
  const codexPending = codex.pendingWorkspaces;
  // Refresh promptly on local turn transitions, without following streaming updates.
  const runningIds = [...claude.sessions, ...codex.sessions]
    .filter((session) => session.running)
    .map((session) => session.identity.id)
    .join(',');

  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (document.visibilityState === 'visible') {
        const busy = await window.api.git.worktreeBusy({ workspaceId }).catch(() => undefined);
        if (active && busy !== undefined) {
          setChecked((previous) =>
            previous?.workspaceId === workspaceId && previous.busy === busy
              ? previous
              : { workspaceId, busy },
          );
        }
      }
      // Other windows' turns are not in the local chat state. Keep one read in flight at a time.
      if (active) timer = setTimeout(() => void refresh(), REFRESH_MS);
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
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
