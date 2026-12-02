// Branches of a saved session (phase 5i.3, ADR 0027).
//
// A turn's end has a fork point (a private ref with the worktree, the staging and the HEAD of that
// moment, `git/checkpoints.ts`) and, in the history, the provider's own point (Claude's last
// assistant message, Codex's turn id). `create` turns one into a branch: after the user's yes in
// the main's native dialog, a new Git worktree beside the repository on a new branch, with the
// files of the fork point; a recent workspace for it; and a history for the branch's session
// whose first record links back to the origin, followed by the source's records up to that turn.
// The branch's session then forks the provider's session cut at that turn (`native`), or, on the
// other provider or without a saved point, starts afresh and the user sends the exported context.
//
// Nothing of the source changes: its history is only read, its worktree's files, index and branch
// are not touched. Nothing here calls a model or a provider: the replay of a history is a read.
import { randomBytes, randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { makeTextCleaner, redactSecrets, type AgentEvent } from '@control-center/event-schema';
import {
  MAX_CLAUDE_MESSAGE_CHARS,
  type AgentProviderName,
  type ClaudeHistoryRecord,
  type ClaudeOrigin,
  type ClaudeTurnEnd,
  type ClaudeWorktree,
} from '@control-center/ipc-contract/claude';
import type {
  ForkContextResult,
  ForkCreate,
  ForkCreateResult,
  ForkError,
  ForkTurn,
} from '@control-center/ipc-contract/fork';
import type { GitError } from '@control-center/ipc-contract';
import type { HistoryRecord } from '../claude/history';
import { GitFailure } from '../git/repository';
import { planFork, type ForkBranch, type ForkPlan } from '../git/service';
import type { ForkConfirmRequest } from './dialogs';

/** A saved session as the history reads it, with the main's own records. */
export interface SavedSession {
  title: string;
  records: ClaudeHistoryRecord[];
  resume?: string;
  points: ReadonlyMap<string, string>;
}

export interface ForkHistories {
  readSaved(workspaceId: string, historyId: string): Promise<SavedSession | null>;
  createHistory(
    workspaceId: string,
    historyId: string,
    title: string,
    records: readonly HistoryRecord[],
  ): Promise<void>;
}

export interface ForkServiceDeps {
  histories: Record<AgentProviderName, ForkHistories>;
  git: {
    createBranch(
      root: string,
      workspaceId: string,
      pointId: string,
      plan: ForkPlan,
      active: () => boolean,
    ): Promise<ForkBranch>;
    removeBranch(root: string, plan: ForkPlan): Promise<void>;
  };
  /** Adds the branch's folder to the recent workspaces; its id, or null if it does not resolve. */
  addWorkspace(root: string): Promise<string | null>;
  /** The native dialog of window `owner`; a failure counts as Cancel. */
  confirm(owner: number, request: ForkConfirmRequest): Promise<boolean>;
  /** The branch's slug; default 8 random hex digits. */
  slug?: () => string;
}

const LABEL: Record<AgentProviderName, 'Claude' | 'Codex'> = { claude: 'Claude', codex: 'Codex' };

/** The records of a saved session up to the end of turn `turnId`, and that end. */
export function sliceToTurn(records: readonly ClaudeHistoryRecord[], turnId: string) {
  const at = records.findIndex((record) => record.kind === 'turn-end' && record.turnId === turnId);
  if (at < 0) return null;
  const before = records.slice(0, at);
  const turns = records.filter((record) => record.kind === 'prompt').length;
  return {
    records: before,
    end: records[at] as ClaudeTurnEnd,
    turn: before.filter((record) => record.kind === 'prompt').length,
    turns,
  };
}

/**
 * What a branch's history copies from its source: prompts, events and worktrees. Checkpoints,
 * their warnings and turn ends name refs of the source workspace, so they stay there: a branch
 * forks again only from its own turns.
 */
function copied(records: readonly ClaudeHistoryRecord[]): ClaudeHistoryRecord[] {
  return records.filter(
    (record) => record.kind === 'prompt' || record.kind === 'events' || record.kind === 'worktree',
  );
}

function gitError(error: unknown): ForkError {
  const reason: GitError = error instanceof GitFailure ? error.reason : 'failed';
  switch (reason) {
    case 'workspace-unavailable':
    case 'stale':
    case 'unsupported':
    case 'git-unavailable':
      return reason;
    case 'not-repository':
      return 'unsupported';
    case 'busy':
      return 'busy';
    default:
      return 'failed';
  }
}

const MARKDOWN_SPECIAL = /^(#|>|-|\*|\d+\.|```)/gmu;
/** A user's or agent's text inside the export: never a heading or a fence of the export itself. */
const quote = (text: string) => text.replace(MARKDOWN_SPECIAL, '\\$1').trim();

/** One turn of the export: the prompt, the answers of the main agent, a summary of the tools. */
function exportTurn(index: number, prompt: string, events: readonly AgentEvent[]): string {
  const parts = [`## Turn ${index}`, '', '**User:**', '', quote(prompt)];
  const tools = new Map<string, number>();
  for (const event of events) {
    if (event.type === 'message.assistant' && event.agentId === 'main') {
      const who = event.provider === 'codex' ? 'Codex' : 'Claude';
      parts.push('', `**${who}:**`, '', quote(event.text));
    } else if (event.type === 'tool.called') {
      const target = event.target ? ` ${event.target.replace(/\s+/g, ' ').slice(0, 160)}` : '';
      const key = `${event.tool}${target}`;
      tools.set(key, (tools.get(key) ?? 0) + 1);
    }
  }
  if (tools.size) {
    parts.push('', '**Tools used** (already run; not to be run again):', '');
    for (const [call, times] of tools)
      parts.push(`- \`${call.replace(/`/g, "'")}\`${times > 1 ? ` ×${times}` : ''}`);
  }
  return parts.join('\n');
}

/**
 * The conversation up to a turn as Markdown, for a branch on another provider: cleaned again
 * (`redactSecrets`, root → `.`), at most one message long. The oldest turns go first when it is too
 * long; a single turn too long keeps its end.
 */
export function exportContext(
  title: string,
  records: readonly ClaudeHistoryRecord[],
  clean: (text: string) => string,
): { text: string; truncated: boolean } {
  const turns: string[] = [];
  let prompt: string | undefined;
  let events: AgentEvent[] = [];
  const flush = () => {
    if (prompt !== undefined) turns.push(exportTurn(turns.length + 1, prompt, events));
    prompt = undefined;
    events = [];
  };
  for (const record of records) {
    if (record.kind === 'prompt') {
      flush();
      prompt = record.text;
    } else if (record.kind === 'events' && prompt !== undefined) {
      events.push(...record.events);
    }
  }
  flush();
  const head = [
    '# Context from an earlier session',
    '',
    `This conversation continues “${title.replace(/\s+/g, ' ').slice(0, 120)}” from its turn ${turns.length}. The files of this folder are as that turn left them. Read the earlier turns below, then wait for my next message.`,
  ].join('\n');
  const omitted = '_Earlier turns omitted._';
  const limit = MAX_CLAUDE_MESSAGE_CHARS;
  const finish = (body: string[]) => clean(redactSecrets([head, ...body].join('\n\n')));
  let body = turns;
  let truncated = false;
  let text = finish(body);
  while (text.length > limit && body.length > 1) {
    body = body.slice(1);
    truncated = true;
    text = finish([omitted, ...body]);
  }
  if (text.length > limit) {
    truncated = true;
    text = text.slice(0, head.length + 2) + text.slice(text.length - (limit - head.length - 2));
  }
  return { text, truncated };
}

export function createForkService(deps: ForkServiceDeps) {
  /** One branch at a time: the dialog, the worktree and the history are one step. */
  let creating = false;
  const slug = deps.slug ?? (() => randomBytes(4).toString('hex'));

  async function read(request: ForkTurn) {
    const saved = await deps.histories[request.provider]
      .readSaved(request.workspaceId, request.historyId)
      .catch(() => null);
    if (!saved) return { ok: false as const, error: 'history-unavailable' as const };
    const slice = sliceToTurn(saved.records, request.turnId);
    if (!slice) return { ok: false as const, error: 'not-forkable' as const };
    return { ok: true as const, saved, slice };
  }

  return {
    /** The exported context of a turn (`fork:context`). `root`: the active workspace's root. */
    async context(request: ForkTurn, root: string): Promise<ForkContextResult> {
      const found = await read(request);
      if (!found.ok) return { ok: false, error: found.error };
      const { text, truncated } = exportContext(
        found.saved.title,
        [...found.slice.records, found.slice.end],
        makeTextCleaner(root),
      );
      return text ? { ok: true, text, truncated } : { ok: false, error: 'not-forkable' };
    },

    /**
     * A branch from a turn (`fork:create`) of window `owner`. `root`: the active workspace's root,
     * `active`: whether it still is (and the window still owns the request).
     */
    async create(
      owner: number,
      request: ForkCreate,
      root: string,
      active: () => boolean,
    ): Promise<ForkCreateResult> {
      if (creating) return { ok: false, error: 'busy' };
      creating = true;
      try {
        const found = await read(request);
        if (!found.ok) return { ok: false, error: found.error };
        const { saved, slice } = found;
        const checkpoint = slice.end.checkpoint;
        if (!checkpoint) return { ok: false, error: 'not-forkable' };
        const point = saved.points.get(request.turnId);
        const native = request.target === request.provider && saved.resume && point;
        const context = native ? 'native' : 'export';
        let plan: ForkPlan;
        try {
          plan = planFork(root, slug());
        } catch (error) {
          return { ok: false, error: gitError(error) };
        }
        const clean = makeTextCleaner(root);
        const sourceWorktree: Omit<ClaudeWorktree, 'kind'> = slice.records.findLast(
          (record): record is ClaudeWorktree => record.kind === 'worktree',
        ) ?? { name: clean(win32.basename(root)) || 'workspace', branch: null };
        const confirmed = await Promise.resolve()
          .then(() =>
            deps.confirm(owner, {
              title: saved.title,
              turn: slice.turn,
              turns: slice.turns,
              source: sourceWorktree.name,
              folder: plan.root,
              branch: plan.branch,
              target: LABEL[request.target],
              context,
            }),
          )
          .catch(() => false);
        if (!confirmed) return { ok: false, error: 'cancelled' };
        if (!active()) return { ok: false, error: 'workspace-unavailable' };
        let branch: ForkBranch;
        try {
          branch = await deps.git.createBranch(
            root,
            request.workspaceId,
            checkpoint.id,
            plan,
            active,
          );
        } catch (error) {
          return { ok: false, error: gitError(error) };
        }
        try {
          const workspaceId = await deps.addWorkspace(branch.root);
          if (!workspaceId) throw new Error('The branch folder does not resolve');
          const historyId = randomUUID();
          const origin: ClaudeOrigin = {
            kind: 'origin',
            provider: request.provider,
            workspaceId: request.workspaceId,
            historyId: request.historyId,
            turnId: request.turnId,
            title: saved.title,
            worktree: { name: sourceWorktree.name, branch: sourceWorktree.branch },
            context,
          };
          await deps.histories[request.target].createHistory(workspaceId, historyId, saved.title, [
            origin,
            ...(native ? [{ kind: 'fork' as const, resume: saved.resume!, at: point! }] : []),
            ...copied(slice.records),
          ]);
          const branchClean = makeTextCleaner(branch.root);
          return {
            ok: true,
            workspaceId,
            historyId,
            provider: request.target,
            context,
            worktree: {
              name: branchClean(branch.name) || 'workspace',
              branch: branchClean(branch.branch) || null,
            },
          };
        } catch {
          await deps.git.removeBranch(root, plan).catch(() => undefined);
          return { ok: false, error: 'failed' };
        }
      } finally {
        creating = false;
      }
    },
  };
}
