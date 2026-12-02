import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodexStartResult } from '@control-center/ipc-contract/codex';
import type { AgentAccessNotice, AgentCatalog, AgentConfig } from '@control-center/ipc-contract';
import type {
  ClaudeEditable,
  ClaudeHistoryRecord,
  ClaudeHistorySummary,
  ClaudePermission,
  ClaudePermissionChoice,
  ClaudeRespondResult,
  ClaudeStartResult,
  ClaudeUpdate,
  ClaudeWorktree,
} from '@control-center/ipc-contract/claude';
import { providerName, type ChatProvider } from './identity';

export { providerName, worktreeLabel, type ChatProvider, type SessionIdentity } from './identity';

interface Chat {
  id?: string;
  historyId?: string;
  resumable?: boolean;
  status: 'idle' | 'running' | 'closed';
  records: ClaudeHistoryRecord[];
  partial: string;
  permissions: ClaudePermission[];
  draft: string;
  catalog?: AgentCatalog | undefined;
  /** Why the access level is not the user's last choice (phase 5j.1), until it changes. */
  accessNotice?: AgentAccessNotice | undefined;
  worktree?: ClaudeWorktree;
  dismissedModelWarning?: boolean;
  muteModelWarnings?: boolean;
  error?: string;
}

const blank: Chat = { status: 'idle', records: [], partial: '', permissions: [], draft: '' };
const startError: Record<
  Exclude<ClaudeStartResult | CodexStartResult, 'started' | 'limit' | 'failed'>,
  string
> = {
  'claude-unavailable': 'Claude Code was not found on PATH.',
  'codex-unavailable': 'Codex is unavailable. Install or sign in through the Codex CLI.',
  'workspace-unavailable': 'Open this workspace again to send a message.',
  'history-unavailable': 'This session could not be resumed.',
};

function applyUpdate(chat: Chat, update: ClaudeUpdate): Chat {
  switch (update.kind) {
    case 'permissions':
      return { ...chat, permissions: update.requests };
    case 'partial':
      return { ...chat, partial: update.text };
    case 'status':
      return {
        ...chat,
        status: update.status,
        ...(update.status !== 'running' && { partial: '', permissions: [] }),
      };
    case 'config':
      return {
        ...chat,
        catalog: update.catalog,
        accessNotice:
          update.notice ??
          (chat.catalog?.current.access === update.catalog.current.access
            ? chat.accessNotice
            : undefined),
        dismissedModelWarning:
          chat.catalog?.current.model === update.catalog.current.model &&
          Boolean(chat.dismissedModelWarning),
      };
    case 'events':
      return { ...chat, records: [...chat.records, { kind: 'events', events: update.events }] };
    case 'prompt':
      return { ...chat, records: [...chat.records, { kind: 'prompt', text: update.text }] };
    case 'checkpoint':
      return {
        ...chat,
        records: [...chat.records, { kind: 'checkpoint', checkpoint: update.checkpoint }],
      };
    case 'checkpoint-warning':
      return {
        ...chat,
        records: [...chat.records, { kind: 'checkpoint-warning', code: update.code }],
      };
    case 'worktree':
      return {
        ...chat,
        worktree: { kind: 'worktree', name: update.name, branch: update.branch },
      };
  }
}

export function useAgentChat(provider: ChatProvider, workspaceId?: string) {
  const [chats, setChats] = useState<Record<string, Chat>>({});
  const owners = useRef(new Map<string, string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const busy = useRef(new Set<string>());
  const chat = (workspaceId && chats[workspaceId]) || blank;
  const sessions = useMemo(
    () =>
      Object.entries(chats).flatMap(([workspaceId, chat]) => {
        const id = chat.id ?? chat.historyId;
        if (!id) return [];
        return [
          {
            identity: { id, workspaceId, provider, worktree: chat.worktree },
            records: chat.records,
            running: chat.status === 'running',
            live: Boolean(chat.id && chat.status !== 'closed'),
            permissions: chat.permissions.length,
            status: chat.permissions.length
              ? 'Approval needed'
              : chat.status === 'running'
                ? 'Working'
                : chat.status === 'closed'
                  ? 'Closed'
                  : chat.id
                    ? 'Ready'
                    : 'Saved session',
          },
        ];
      }),
    [chats, provider],
  );
  const api = window.api[provider];
  const name = providerName[provider];
  const listHistory = useCallback(
    async (): Promise<ClaudeHistorySummary[]> =>
      workspaceId ? api.listHistory({ workspaceId }) : [],
    [api, workspaceId],
  );

  const update = (workspace: string, change: (value: Chat) => Chat) => {
    setChats((previous) => ({
      ...previous,
      [workspace]: change(previous[workspace] ?? blank),
    }));
  };

  useEffect(() => {
    const byId = owners.current;
    return api.onUpdated((event) => {
      const workspace = byId.get(event.id);
      if (workspace) update(workspace, (value) => applyUpdate(value, event));
    });
  }, [api]);

  const perform = async <T>(action: (workspace: string) => Promise<T>, busyMessage?: string) => {
    if (!workspaceId) return;
    const workspace = workspaceId;
    if (busy.current.has(workspace)) {
      if (busyMessage) update(workspace, (value) => ({ ...value, error: busyMessage }));
      return;
    }
    busy.current.add(workspace);
    setPending(new Set(busy.current));
    update(workspace, (value) => ({ ...value, error: undefined }));
    try {
      return await action(workspace);
    } catch {
      update(workspace, (value) => ({
        ...value,
        error: `${name} session action failed. Try again.`,
      }));
    } finally {
      busy.current.delete(workspace);
      setPending(new Set(busy.current));
    }
  };

  const open = async (workspace: string, historyId?: string) => {
    const id = crypto.randomUUID();
    owners.current.set(id, workspace);
    try {
      const result = await api.start({ id, workspaceId: workspace, historyId });
      if (result === 'started') {
        update(workspace, (value) => ({ ...value, id, status: 'idle' }));
        return id;
      }
      update(workspace, (value) => ({
        ...value,
        error:
          result === 'limit'
            ? `Close an open ${name} session before starting another.`
            : result === 'failed'
              ? `${name} could not start. See Problems for details.`
              : startError[result],
      }));
    } catch {
      owners.current.delete(id);
      throw new Error(`Could not start ${name}`);
    }
    owners.current.delete(id);
    return undefined;
  };

  const close = async () => {
    if (!chat.id) return;
    await api.close({ id: chat.id });
    owners.current.delete(chat.id);
  };

  return {
    ...chat,
    provider,
    name,
    pending: workspaceId !== undefined && pending.has(workspaceId),
    pendingWorkspaces: pending,
    sessions,
    setDraft(draft: string) {
      if (workspaceId) update(workspaceId, (value) => ({ ...value, draft }));
    },
    listHistory,
    loadHistory: (historyId: string) =>
      perform(async (workspace) => {
        if (chat.status === 'running') return;
        const previous = await api.readHistory({ workspaceId: workspace, historyId });
        if (!previous) {
          update(workspace, (value) => ({
            ...value,
            error: 'This session history is unavailable.',
          }));
          return;
        }
        await close();
        const worktree = previous.records.findLast((record) => record.kind === 'worktree');
        update(workspace, () => ({ ...blank, ...previous, historyId, worktree }));
        return true;
      }),
    resume: () =>
      perform(async (workspace) => {
        if (chat.historyId && chat.resumable && !chat.id) await open(workspace, chat.historyId);
      }),
    prepare: () =>
      perform(async (workspace) => {
        if (!chat.id && !chat.historyId) await open(workspace);
      }),
    configure: (config: AgentConfig) =>
      perform(async (workspace) => {
        if (!chat.id || chat.status !== 'idle') return;
        const result = await api.configure({ id: chat.id, ...config });
        // `cancelled`: the user said no in the main's Full access dialog; nothing changed
        if (result === 'applied' || result === 'cancelled') return;
        update(workspace, (value) => ({
          ...value,
          error:
            result === 'invalid'
              ? `${name} does not offer this model, effort and access combination.`
              : `This ${name} session is closed. Start a new chat to change its settings.`,
        }));
      }),
    dismissModelWarning(mute = false) {
      if (!workspaceId) return;
      update(workspaceId, (value) => ({
        ...value,
        dismissedModelWarning: true,
        muteModelWarnings: mute || Boolean(value.muteModelWarnings),
      }));
    },
    newSession: () =>
      perform(async (workspace) => {
        if (chat.status === 'running') return;
        await close();
        // A closed session hides its composer: keep the unsent message for the new chat.
        update(workspace, (value) => ({
          ...blank,
          draft: value.status === 'closed' ? value.draft : '',
        }));
      }),
    send: (text: string) =>
      perform(async (workspace) => {
        if (chat.status !== 'idle' || (chat.historyId && !chat.id)) return;
        const id = chat.id ?? (await open(workspace));
        if (!id) return;
        const result = await api.send({ id, text });
        if (result === 'started') {
          update(workspace, (value) => (value.draft === text ? { ...value, draft: '' } : value));
          return;
        }
        if (result === 'closed') {
          owners.current.delete(id);
          update(workspace, (value) => ({
            ...value,
            catalog: undefined,
            status: 'closed',
            permissions: [],
          }));
        }
        update(workspace, (value) => ({
          ...value,
          error:
            result === 'closed'
              ? 'This session ended. Start a new chat or resume it from History.'
              : result === 'busy'
                ? 'A turn or Git operation is already running in this worktree. Try again when it finishes.'
                : result === 'checkpoint-busy'
                  ? 'Finish the current Git operation and retry.'
                  : 'The message could not be sent. Try again.',
        }));
      }),
    interrupt: () =>
      perform(async (workspace) => {
        if (chat.id && !(await api.interrupt({ id: chat.id })))
          update(workspace, (value) => ({ ...value, error: `${name} is no longer running.` }));
      }),
    /**
     * A decision on a pending request. `edit` (Claude only, phase 5i.2): changed arguments,
     * checked again in main. Resolves to the main's answer, or undefined when nothing was sent.
     */
    respond: (
      requestId: string,
      choice: ClaudePermissionChoice,
      edit?: ClaudeEditable,
    ): Promise<ClaudeRespondResult | undefined> =>
      perform(async (workspace) => {
        if (!chat.id) return undefined;
        const result: ClaudeRespondResult =
          provider === 'claude'
            ? await window.api.claude.respond({
                id: chat.id,
                requestId,
                choice,
                ...(edit && { edit }),
              })
            : await window.api.codex.respond({ id: chat.id, requestId, choice });
        if (result === 'resolved' || result === 'invalid-edit') return result;
        update(workspace, (value) => {
          const request = value.permissions.find(
            (permission) => permission.requestId === requestId,
          );
          const error =
            result === 'stale' || !value.id || !request
              ? 'This permission request is no longer open.'
              : choice === 'session' && !request.canRemember
                ? 'This session has reached its approval limit. Choose Approve or Deny.'
                : 'Could not submit the permission decision. Try again.';
          return { ...value, error };
        });
        return result;
      }, 'Wait for the current action to finish, then submit your permission decision again.'),
  };
}

export type AgentChat = ReturnType<typeof useAgentChat>;
