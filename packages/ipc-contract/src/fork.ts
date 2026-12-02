// Branches of a saved session (phase 5i.3, ADR 0027): from the end of a turn that has a checkpoint,
// the main process creates a Git worktree beside the repository (`<repo>-vernier-<slug>`, branch
// `vernier/<slug>`) holding the files as that turn left them, and a history for the branch's
// session that links back to its origin. The renderer names only a saved session, a turn and the
// provider of the branch: the folder, the branch name and the Git commands are the main's, and
// the user confirms them in a native dialog of the main.
import { z } from 'zod';
import {
  AgentProviderSchema,
  ClaudeWorktreeSchema,
  ForkContextModeSchema,
  MAX_CLAUDE_MESSAGE_CHARS,
} from './claude';
import { WorkspaceIdSchema } from './workspace';

/** A turn of a saved session of the active workspace. */
export const ForkTurnSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  provider: AgentProviderSchema,
  historyId: z.uuid(),
  turnId: z.uuid(),
});
export type ForkTurn = z.infer<typeof ForkTurnSchema>;

/** `target`: the provider of the branch's session; another provider always gets `export`. */
export const ForkCreateSchema = ForkTurnSchema.extend({ target: AgentProviderSchema });
export type ForkCreate = z.infer<typeof ForkCreateSchema>;

/**
 * Why a branch was not created. `workspace-unavailable`: the workspace is not the active one, or
 * its folder moved. `history-unavailable`: no such saved session. `not-forkable`: no such turn,
 * or the turn has no checkpoint. `stale`: the checkpoint is gone (older than the kept ones).
 * `unsupported`: the workspace is not the root of its Git worktree, the repository has no commit,
 * or its files use Git filters. `cancelled`: the user said no in the native dialog. `busy`:
 * another branch is being created. `git-unavailable` and `failed`: Git could not do it.
 */
export const ForkErrorSchema = z.enum([
  'workspace-unavailable',
  'history-unavailable',
  'not-forkable',
  'stale',
  'unsupported',
  'cancelled',
  'busy',
  'git-unavailable',
  'failed',
]);
export type ForkError = z.infer<typeof ForkErrorSchema>;

const failure = z.strictObject({ ok: z.literal(false), error: ForkErrorSchema });

/**
 * The new branch: a recent workspace (select it with `workspace:select-recent`, then start its
 * session with `claude:start`/`codex:start` and `historyId`). With `context: 'export'` the
 * session starts empty and the renderer offers `fork:context` to the user before sending it.
 */
export const ForkCreateResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    workspaceId: WorkspaceIdSchema,
    historyId: z.uuid(),
    provider: AgentProviderSchema,
    context: ForkContextModeSchema,
    worktree: ClaudeWorktreeSchema.omit({ kind: true }),
  }),
  failure,
]);
export type ForkCreateResult = z.infer<typeof ForkCreateResultSchema>;

/**
 * The conversation up to a turn as cleaned Markdown (prompts, answers, a summary of the tools),
 * for a branch on another provider. At most one message long: the oldest turns are dropped first
 * (`truncated`). Never sent by the main: the renderer shows it and the user sends it.
 */
export const ForkContextResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    text: z.string().min(1).max(MAX_CLAUDE_MESSAGE_CHARS),
    truncated: z.boolean(),
  }),
  failure,
]);
export type ForkContextResult = z.infer<typeof ForkContextResultSchema>;
