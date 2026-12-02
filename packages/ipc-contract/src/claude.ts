// Claude Code sessions (phase 4.1): the renderer opens a session in the active workspace, sends
// messages, interrupts or closes it, and receives its AgentEvents and status as push updates.
// The renderer never names a program, a flag or a path: the main process decides how `claude`
// runs (see apps/desktop/src/main/claude and ADR 0009).
import { agentEventSchema } from '@control-center/event-schema';
import { z } from 'zod';
import { AgentAccessNoticeSchema, AgentCatalogSchema, AgentConfigSchema } from './agent-config';
import { GitCheckpointSchema, GitErrorSchema } from './git';
import { WorkspaceIdSchema } from './workspace';

export const MAX_CLAUDE_SESSIONS = 4;
export const MAX_CLAUDE_MESSAGE_CHARS = 100_000;
/** Events per push: a burst is split into several updates. */
export const CLAUDE_EVENTS_PER_UPDATE = 200;

export const ClaudeSessionIdSchema = z.uuid();
export const ClaudeTargetSchema = z.strictObject({ id: ClaudeSessionIdSchema });

export const ClaudeWorkspaceSchema = z.strictObject({ workspaceId: WorkspaceIdSchema });
export const ClaudeHistoryTargetSchema = ClaudeWorkspaceSchema.extend({ historyId: z.uuid() });
export const ClaudeStartSchema = ClaudeTargetSchema.extend({
  workspaceId: WorkspaceIdSchema,
  historyId: z.uuid().optional(),
});
export const ClaudeStartResultSchema = z.enum([
  'started',
  'workspace-unavailable',
  'claude-unavailable',
  'history-unavailable',
  'limit',
  'failed',
]);
export type ClaudeStartResult = z.infer<typeof ClaudeStartResultSchema>;

export const ClaudeSendSchema = ClaudeTargetSchema.extend({
  text: z.string().min(1).max(MAX_CLAUDE_MESSAGE_CHARS),
});
export const ClaudeSendResultSchema = z.enum([
  'started',
  'busy',
  'closed',
  'workspace-unavailable',
  'checkpoint-busy',
]);
export type ClaudeSendResult = z.infer<typeof ClaudeSendResultSchema>;

/**
 * Model, effort and access level for the next turns (phases 5f and 5j.1): checked in main against
 * the session's catalog; `full` also needs the user's answer to a native dialog of the main.
 */
export const ClaudeConfigureSchema = ClaudeTargetSchema.extend(AgentConfigSchema.shape);

export const ClaudeStatusSchema = z.enum(['idle', 'running', 'closed']);

export const MAX_CLAUDE_PERMISSION_REQUESTS = 16;
export const MAX_CLAUDE_PERMISSION_DETAILS = 16_384;
export const ClaudePermissionChoiceSchema = z.enum(['approve', 'deny', 'session']);
export type ClaudePermissionChoice = z.infer<typeof ClaudePermissionChoiceSchema>;

/** Longest text of an argument the user can edit (phase 5i.2): a command, a file's content. */
export const MAX_CLAUDE_EDIT_CHARS = 100_000;
export const MAX_CLAUDE_EDIT_PATH_CHARS = 1024;
export const MAX_CLAUDE_MULTI_EDITS = 64;
const EditTextSchema = z.string().max(MAX_CLAUDE_EDIT_CHARS);
/**
 * A file path relative to the session's root, `/`-separated. The main resolves it inside the
 * session's worktree (no `..`, no link, no protected name) before it reaches the CLI.
 */
const EditPathSchema = z.string().min(1).max(MAX_CLAUDE_EDIT_PATH_CHARS);
const StringEditSchema = z.strictObject({
  oldString: EditTextSchema.min(1),
  newString: EditTextSchema,
  replaceAll: z.boolean(),
});
/**
 * The arguments of a pending Claude call the user may change before approving it (phase 5i.2):
 * the command of `Bash`, the path and content of `Write`, `Edit` and `MultiEdit`. Nothing else
 * of the call is editable; the main keeps the other arguments as Claude sent them.
 */
export const ClaudeEditableSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bash'), command: EditTextSchema.min(1) }),
  z.strictObject({ kind: z.literal('write'), path: EditPathSchema, content: EditTextSchema }),
  z.strictObject({ kind: z.literal('edit'), path: EditPathSchema, ...StringEditSchema.shape }),
  z.strictObject({
    kind: z.literal('multi-edit'),
    path: EditPathSchema,
    edits: z.array(StringEditSchema).min(1).max(MAX_CLAUDE_MULTI_EDITS),
  }),
]);
export type ClaudeEditable = z.infer<typeof ClaudeEditableSchema>;

/**
 * The longest text of edited arguments (`claudeEditSummary`): the main shows it whole in its
 * native dialog before Claude receives it, so nothing the user confirms is cut. A request whose
 * arguments are longer stays read-only (`too-large`); a longer edit is refused at the IPC gate.
 */
export const MAX_CLAUDE_EDIT_CONFIRM_CHARS = 4000;

// Characters a dialog would not show as themselves: controls (a NUL ends the native dialog's
// text early on Windows), format characters (bidirectional overrides, zero-width), every
// default-ignorable code point (combining grapheme joiner, variation selectors, fillers), line
// and paragraph separators, every space but the ASCII one (a no-break space looks the same in
// the dialog's font), lone surrogates, and the escape's own opening bracket.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}⟨]/gu;
const escapeHidden = (text: string, keepNewlines: boolean) =>
  text.replace(HIDDEN, (char) =>
    char === ' ' || (keepNewlines && char === '\n')
      ? char
      : `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`,
  );
const count = (text: string) => `${text.length} character${text.length === 1 ? '' : 's'}`;
/**
 * A value as the confirmation shows it, impossible to mistake for another: its exact length in
 * the heading, every line behind a bar (a line of the value never reads as a heading), every
 * hidden character as `⟨U+XXXX⟩`.
 */
const block = (heading: string, value: string) =>
  `${heading} (${count(value)}):\n${escapeHidden(value, true)
    .split('\n')
    .map((line) => `│ ${line}`)
    .join('\n')}`;

/**
 * The edited arguments as the main's confirmation shows them: exactly what will run, in a form
 * where two different edits never read the same (lengths, barred lines, hidden characters made
 * visible). Its length, not the arguments', is what `MAX_CLAUDE_EDIT_CONFIRM_CHARS` limits.
 */
export function claudeEditSummary(edit: ClaudeEditable): string {
  const pair = (item: { oldString: string; newString: string; replaceAll: boolean }) =>
    [
      block(item.replaceAll ? 'Replace every match of' : 'Replace', item.oldString),
      block('With', item.newString),
    ].join('\n');
  const path = edit.kind === 'bash' ? '' : edit.path;
  const file = `File (${count(path)}): ${escapeHidden(path, false)}`;
  switch (edit.kind) {
    case 'bash':
      return block('Command', edit.command);
    case 'write':
      return `${file}\n\n${block('Content', edit.content)}`;
    case 'edit':
      return `${file}\n\n${pair(edit)}`;
    case 'multi-edit':
      return [file, ...edit.edits.map((item, at) => `Change ${at + 1}:\n${pair(item)}`)].join(
        '\n\n',
      );
  }
}

/**
 * Whether `claudeEditSummary(edit)` fits `MAX_CLAUDE_EDIT_CONFIRM_CHARS`. The summary is never
 * shorter than the text of the arguments, so arguments already longer are refused before it is
 * built: an edit within the schema's limits could otherwise expand to millions of characters.
 */
export function claudeEditFitsConfirm(edit: ClaudeEditable): boolean {
  const raw =
    edit.kind === 'bash'
      ? edit.command.length
      : edit.path.length +
        (edit.kind === 'write'
          ? edit.content.length
          : (edit.kind === 'edit' ? [edit] : edit.edits).reduce(
              (sum, item) => sum + item.oldString.length + item.newString.length,
              0,
            ));
  return (
    raw <= MAX_CLAUDE_EDIT_CONFIRM_CHARS &&
    claudeEditSummary(edit).length <= MAX_CLAUDE_EDIT_CONFIRM_CHARS
  );
}

/**
 * Why the arguments of a pending request cannot be edited: `provider` (Codex: its app-server
 * takes no changed arguments), `redacted` (the preview hides secrets or personal paths, so the
 * user would edit a different text), `too-large`, `path` (the file is outside the session's root).
 */
export const ClaudeEditLockSchema = z.enum(['provider', 'redacted', 'too-large', 'path']);
export type ClaudeEditLock = z.infer<typeof ClaudeEditLockSchema>;

const RespondBaseSchema = ClaudeTargetSchema.extend({
  requestId: z.uuid(),
  choice: ClaudePermissionChoiceSchema,
});
/** `edit`: changed arguments, only with `approve` and only for an editable request. */
export const ClaudeRespondSchema = RespondBaseSchema.extend({
  edit: ClaudeEditableSchema.optional(),
})
  .refine((value) => value.edit === undefined || value.choice === 'approve', {
    message: 'Edited arguments go only with approve',
    path: ['edit'],
  })
  .refine((value) => value.edit === undefined || claudeEditFitsConfirm(value.edit), {
    message: 'Edited arguments too long to confirm',
    path: ['edit'],
  });
/** Codex: approve, deny or session; never changed arguments (a strict object refuses `edit`). */
export const CodexRespondBaseSchema = RespondBaseSchema;
/**
 * `resolved`: the CLI has the decision. `stale`: the request is no longer open (answered,
 * cancelled, or its turn ended): a late decision is dropped. `invalid-edit`: the edited
 * arguments failed the main's checks (a path outside the worktree, a request that cannot be
 * edited); the request stays open. `cancelled`: the user did not confirm the edited arguments in
 * the main's native dialog; the request stays open. `failed`: the decision could not be delivered.
 */
export const ClaudeRespondResultSchema = z.enum([
  'resolved',
  'stale',
  'invalid-edit',
  'cancelled',
  'failed',
]);
export type ClaudeRespondResult = z.infer<typeof ClaudeRespondResultSchema>;

/** Most files one request names: every path and move of a Codex patch (1000 changes). */
export const MAX_CLAUDE_PERMISSION_FILES = 2000;

export const ClaudePermissionSchema = z.strictObject({
  requestId: z.uuid(),
  tool: z.string().min(1).max(256),
  details: z.string().max(MAX_CLAUDE_PERMISSION_DETAILS),
  truncated: z.boolean(),
  canRemember: z.boolean(),
  /** The arguments the user may change before approving (phase 5i.2). */
  editable: ClaudeEditableSchema.optional(),
  /** Why the arguments are read-only, when a request of this tool could otherwise be edited. */
  locked: ClaudeEditLockSchema.optional(),
  /**
   * The files of the session's root the request writes, as the map names them (relative,
   * `/`-separated): the Live inspector shows a file node's own request only (phase 5i.2).
   */
  files: z.array(EditPathSchema).max(MAX_CLAUDE_PERMISSION_FILES).optional(),
});
export type ClaudePermission = z.infer<typeof ClaudePermissionSchema>;

export const ClaudePromptSchema = z.strictObject({
  kind: z.literal('prompt'),
  text: z.string().max(MAX_CLAUDE_MESSAGE_CHARS),
});
export const ClaudeEventsSchema = z.strictObject({
  kind: z.literal('events'),
  events: z.array(agentEventSchema).min(1).max(CLAUDE_EVENTS_PER_UPDATE),
});
export const ClaudeCheckpointSchema = z.strictObject({
  kind: z.literal('checkpoint'),
  checkpoint: GitCheckpointSchema,
});
export const ClaudeCheckpointWarningSchema = z.strictObject({
  kind: z.literal('checkpoint-warning'),
  code: GitErrorSchema,
});
/** Printable text without control characters: names Git and the file system gave the main. */
const WorktreeTextSchema = z
  .string()
  .min(1)
  .max(255)
  // eslint-disable-next-line no-control-regex -- control characters are what this rejects.
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
/**
 * Where a session works (phase 5g.1): the Git worktree that holds the session's workspace and its
 * branch when the session opened (`null`: detached HEAD or not a Git repository). The main sends
 * it once the session is open, and saves it in the history with the first prompt of each opening,
 * so the replay can tell two sessions on two worktrees apart.
 */
export const ClaudeWorktreeSchema = z.strictObject({
  kind: z.literal('worktree'),
  /** The worktree folder's name, never its full path. */
  name: WorktreeTextSchema,
  branch: WorktreeTextSchema.nullable(),
});
export type ClaudeWorktree = z.infer<typeof ClaudeWorktreeSchema>;

/**
 * The end of a turn (phase 5i.3, ADR 0027): `turnId` is the app's own id of the turn, the point a
 * branch starts from (`fork:create`). `checkpoint`: the worktree as the turn left it, saved under
 * a private ref; null when it could not be saved (no Git repository, a session opened in a
 * subfolder of its worktree, a Git panel write in progress), and then the turn cannot be branched.
 */
export const ClaudeTurnEndSchema = z.strictObject({
  kind: z.literal('turn-end'),
  turnId: z.uuid(),
  checkpoint: GitCheckpointSchema.nullable(),
});
export type ClaudeTurnEnd = z.infer<typeof ClaudeTurnEndSchema>;

export const AgentProviderSchema = z.enum(['claude', 'codex']);
export type AgentProviderName = z.infer<typeof AgentProviderSchema>;
/**
 * How a branch carries the conversation (phase 5i.3): `native`, the provider resumes its own
 * session cut at the chosen turn (Claude `--resume-session-at` with `--fork-session`, Codex
 * `thread/fork` with `lastTurnId`); `export`, a new session that receives the earlier turns as
 * cleaned Markdown (`fork:context`), after the user has read it.
 */
export const ForkContextModeSchema = z.enum(['native', 'export']);
export type ForkContextMode = z.infer<typeof ForkContextModeSchema>;
/**
 * Where a branch comes from (phase 5i.3): the first record of a branch's history. It names the
 * saved session and the turn of the source workspace; the source history is never changed.
 */
export const ClaudeOriginSchema = z.strictObject({
  kind: z.literal('origin'),
  provider: AgentProviderSchema,
  workspaceId: WorkspaceIdSchema,
  historyId: z.uuid(),
  turnId: z.uuid(),
  /** The source session's title, as its history list shows it. */
  title: z.string().max(120),
  /** The source session's worktree at the turn. */
  worktree: ClaudeWorktreeSchema.omit({ kind: true }),
  context: ForkContextModeSchema,
});
export type ClaudeOrigin = z.infer<typeof ClaudeOriginSchema>;

export const ClaudeHistoryRecordSchema = z.discriminatedUnion('kind', [
  ClaudePromptSchema,
  ClaudeEventsSchema,
  ClaudeCheckpointSchema,
  ClaudeCheckpointWarningSchema,
  ClaudeWorktreeSchema,
  ClaudeTurnEndSchema,
  ClaudeOriginSchema,
]);
export type ClaudeHistoryRecord = z.infer<typeof ClaudeHistoryRecordSchema>;
export const ClaudeHistoryListSchema = z
  .array(
    z.strictObject({
      id: z.uuid(),
      title: z.string().max(120),
      updatedAt: z.iso.datetime(),
      /** The worktree of the session's first opening (phase 5j.1), when the history saved it. */
      worktree: ClaudeWorktreeSchema.omit({ kind: true }).optional(),
      /** A branch (phase 5i.3): the session and the turn it was branched from. */
      origin: ClaudeOriginSchema.omit({ kind: true }).optional(),
    }),
  )
  .max(25);
export type ClaudeHistorySummary = z.infer<typeof ClaudeHistoryListSchema>[number];
export const ClaudeHistorySchema = z.strictObject({
  records: z.array(ClaudeHistoryRecordSchema),
  resumable: z.boolean(),
});
export type ClaudeHistory = z.infer<typeof ClaudeHistorySchema>;

export const MAX_CLAUDE_PARTIAL_CHARS = 100_000;
export const ClaudeUpdateSchema = z.discriminatedUnion('kind', [
  ClaudeTargetSchema.extend({
    kind: z.literal('permissions'),
    requests: z.array(ClaudePermissionSchema).max(MAX_CLAUDE_PERMISSION_REQUESTS),
  }),
  ClaudeEventsSchema.extend(ClaudeTargetSchema.shape),
  ClaudePromptSchema.extend(ClaudeTargetSchema.shape),
  ClaudeCheckpointSchema.extend(ClaudeTargetSchema.shape),
  ClaudeCheckpointWarningSchema.extend(ClaudeTargetSchema.shape),
  ClaudeWorktreeSchema.extend(ClaudeTargetSchema.shape),
  ClaudeTurnEndSchema.extend(ClaudeTargetSchema.shape),
  ClaudeTargetSchema.extend({
    kind: z.literal('partial'),
    text: z.string().max(MAX_CLAUDE_PARTIAL_CHARS),
  }),
  ClaudeTargetSchema.extend({
    kind: z.literal('status'),
    status: ClaudeStatusSchema,
    /** False when hook events are off (no suitable Node): the timeline comes from the stream. */
    hooks: z.boolean(),
  }),
  /**
   * The session's model catalog and current choice (phase 5f): sent once the session is open and
   * again after every `configure` that changed the choice.
   */
  ClaudeTargetSchema.extend({
    kind: z.literal('config'),
    catalog: AgentCatalogSchema,
    /** Why the access level is not the user's last choice (phase 5j.1). */
    notice: AgentAccessNoticeSchema.optional(),
  }),
]);
export type ClaudeUpdate = z.infer<typeof ClaudeUpdateSchema>;
