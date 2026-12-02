import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  claudeEditSummary,
  ClaudeEditableSchema,
  MAX_CLAUDE_EDIT_CHARS,
  MAX_CLAUDE_EDIT_CONFIRM_CHARS,
  MAX_CLAUDE_EDIT_PATH_CHARS,
  MAX_CLAUDE_MULTI_EDITS,
  MAX_CLAUDE_PERMISSION_DETAILS,
  MAX_CLAUDE_PERMISSION_REQUESTS,
  type ClaudeEditable,
  type ClaudeEditLock,
  type ClaudePermission,
  type ClaudePermissionChoice,
  type ClaudeRespondResult,
} from '@control-center/ipc-contract/claude';
import { z } from 'zod';
import {
  fileOfRoot,
  resolveEditableTarget,
  type EditableFs,
  type WorkspaceRoot,
} from '../workspace/paths';

const controlEnvelope = z.looseObject({
  request_id: z.string().min(1).max(256),
});
const toolRequest = z.looseObject({
  subtype: z.literal('can_use_tool'),
  tool_name: z.string().min(1).max(256),
  input: z.record(z.string(), z.unknown()),
});
type ToolRequest = z.infer<typeof toolRequest>;
type Decision =
  | { behavior: 'allow'; updatedInput: ToolRequest['input'] }
  | {
      behavior: 'deny';
      message: string;
    };
type Reply = { subtype: 'success'; response: Decision } | { subtype: 'error'; error: string };

// What Claude Code sends for the tools whose arguments the user may edit (phase 5i.2). Loose:
// other fields (a Bash description, a timeout) pass through unchanged.
const bashInput = z.looseObject({ command: z.string() });
const writeInput = z.looseObject({ file_path: z.string(), content: z.string() });
const stringEdit = z.looseObject({
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});
const editInput = z.looseObject({ file_path: z.string(), ...stringEdit.shape });
const multiEditInput = z.looseObject({
  file_path: z.string(),
  edits: z.array(stringEdit),
});
const EDITABLE_TOOLS = new Set(['Bash', 'Write', 'Edit', 'MultiEdit']);

interface Pending {
  wireId: string;
  tool: ToolRequest;
  fingerprint: string;
  view: Omit<ClaudePermission, 'canRemember'>;
}

const MAX_SESSION_APPROVALS = 128;
const deny = (message: string): Decision => ({ behavior: 'deny', message });
const allow = (input: ToolRequest['input']): Decision => ({
  behavior: 'allow',
  updatedInput: input,
});

const MAX_PREVIEW_DEPTH = 32;

/**
 * The input with every key and string value cleaned one by one, before it becomes JSON: in the
 * JSON text a Windows path or a secret is escaped (`C:\\Users\\…`, `\"`), and the cleaner would
 * no longer recognise it.
 */
function cleanValues(value: unknown, clean: (text: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return clean(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_PREVIEW_DEPTH) return '…';
  if (Array.isArray(value)) return value.map((item) => cleanValues(item, clean, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [clean(key), cleanValues(item, clean, depth + 1)]),
  );
}

function displayDetails(details: string): Pick<ClaudePermission, 'details' | 'truncated'> {
  if (details.length <= MAX_CLAUDE_PERMISSION_DETAILS) return { details, truncated: false };
  const marker = `… (truncated, ${details.length} chars)`;
  return {
    details: details.slice(0, MAX_CLAUDE_PERMISSION_DETAILS - marker.length) + marker,
    truncated: true,
  };
}

/** A path inside `root`, as the renderer shows it: relative and `/`-separated. */
function relativePath(root: string, file: string): string | undefined {
  if (!path.isAbsolute(file)) return undefined;
  const relative = path.relative(root, path.resolve(file));
  if (!relative || relative === '..' || relative.startsWith('..\\') || path.isAbsolute(relative))
    return undefined;
  return relative.replaceAll('\\', '/');
}

type EditView = { editable: ClaudeEditable } | { locked: ClaudeEditLock } | undefined;

/**
 * What of a request the user may edit. The renderer gets the original text, so only text the
 * cleaner leaves as it is: a redacted secret or a home path replaced by `~` would come back as a
 * different argument. Such a request stays read-only (`redacted`), and so does one too long to
 * edit or a file outside the session's root.
 */
export function editableView(
  tool: ToolRequest,
  root: string,
  clean: (text: string) => string,
): EditView {
  if (!EDITABLE_TOOLS.has(tool.tool_name)) return undefined;
  let lock: ClaudeEditLock | undefined;
  const text = (value: string) => {
    if (value.length > MAX_CLAUDE_EDIT_CHARS) lock ??= 'too-large';
    else if (clean(value) !== value) lock ??= 'redacted';
    return value;
  };
  const file = (value: string) => {
    const relative = relativePath(root, value);
    if (!relative) lock ??= 'path';
    else if (relative.length > MAX_CLAUDE_EDIT_PATH_CHARS) lock ??= 'too-large';
    else if (clean(relative) !== relative) lock ??= 'redacted';
    return relative ?? '';
  };
  const edit = (value: z.infer<typeof stringEdit>) => ({
    oldString: text(value.old_string),
    newString: text(value.new_string),
    replaceAll: value.replace_all ?? false,
  });
  let candidate: unknown;
  switch (tool.tool_name) {
    case 'Bash': {
      const input = bashInput.safeParse(tool.input);
      if (!input.success) return undefined;
      candidate = { kind: 'bash', command: text(input.data.command) };
      break;
    }
    case 'Write': {
      const input = writeInput.safeParse(tool.input);
      if (!input.success) return undefined;
      candidate = {
        kind: 'write',
        path: file(input.data.file_path),
        content: text(input.data.content),
      };
      break;
    }
    case 'Edit': {
      const input = editInput.safeParse(tool.input);
      if (!input.success) return undefined;
      candidate = { kind: 'edit', path: file(input.data.file_path), ...edit(input.data) };
      break;
    }
    case 'MultiEdit': {
      const input = multiEditInput.safeParse(tool.input);
      if (!input.success) return undefined;
      if (input.data.edits.length > MAX_CLAUDE_MULTI_EDITS) return { locked: 'too-large' };
      candidate = {
        kind: 'multi-edit',
        path: file(input.data.file_path),
        edits: input.data.edits.map(edit),
      };
      break;
    }
  }
  if (lock) return { locked: lock };
  const parsed = ClaudeEditableSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  // the main's dialog shows the arguments whole: longer ones cannot be confirmed, so not edited
  if (claudeEditSummary(parsed.data).length > MAX_CLAUDE_EDIT_CONFIRM_CHARS)
    return { locked: 'too-large' };
  return { editable: parsed.data };
}

const fileArgument = z.looseObject({
  file_path: z.string().optional(),
  notebook_path: z.string().optional(),
});

/**
 * The file of the session's root a request writes (`file_path`, or `notebook_path` of a
 * `NotebookEdit`), as the map names it, so the Live inspector can show a file node's own
 * request: never guessed from the details, where the text being written may name other files.
 * Absent for a file outside the root (with the root's exact case, `fileOfRoot`), or one the
 * cleaner would change.
 */
function requestFiles(tool: ToolRequest, root: string, clean: (text: string) => string) {
  const input = fileArgument.safeParse(tool.input);
  if (!input.success) return undefined;
  const raw = input.data.file_path ?? input.data.notebook_path;
  const file = raw === undefined ? undefined : fileOfRoot(root, raw);
  if (!file || file.length > MAX_CLAUDE_EDIT_PATH_CHARS || clean(file) !== file) return undefined;
  return [file];
}

const toWire = (edit: { oldString: string; newString: string; replaceAll: boolean }) => ({
  old_string: edit.oldString,
  new_string: edit.newString,
  replace_all: edit.replaceAll,
});

/**
 * The input Claude receives for an approval with edited arguments: the original input with only
 * the editable fields replaced. The file of a write, changed or not, must resolve inside the
 * session's root without a link or a protected name (`resolveEditablePath`): a path shown as
 * inside the folder may still lead out of it through a junction. A `MultiEdit` keeps its number
 * of changes, and each change keeps its other fields. `target`: the identity of the file written
 * (`resolveEditableTarget`), compared before and after the dialog; absent for `Bash`.
 * Null: the edit does not fit the request, or its path is refused.
 */
async function editedInput(
  pending: Pending,
  edit: ClaudeEditable,
  root: WorkspaceRoot,
  fs: EditableFs | undefined,
): Promise<{ input: ToolRequest['input']; target?: string } | null> {
  const original = pending.view.editable;
  if (!original || original.kind !== edit.kind) return null;
  const checked = ClaudeEditableSchema.safeParse(edit);
  if (!checked.success) return null;
  const value = checked.data;
  const input = { ...pending.tool.input };
  if (value.kind === 'bash') return { input: { ...input, command: value.command } };
  if (original.kind === 'bash') return null;
  const resolved = await resolveEditableTarget(root, value.path, fs);
  if (resolved === null) return null;
  input.file_path = resolved.path;
  const target = resolved.identity;
  switch (value.kind) {
    case 'write':
      return { input: { ...input, content: value.content }, target };
    case 'edit': {
      const { oldString, newString, replaceAll } = value;
      return { input: { ...input, ...toWire({ oldString, newString, replaceAll }) }, target };
    }
    case 'multi-edit': {
      const entries = multiEditInput.safeParse(pending.tool.input);
      if (!entries.success || entries.data.edits.length !== value.edits.length) return null;
      const from = entries.data.edits;
      const edits = value.edits.map((item, at) => ({ ...from[at], ...toWire(item) }));
      return { input: { ...input, edits }, target };
    }
  }
}

/** What the native dialog shows before edited arguments reach Claude: exactly what will run. */
export interface ClaudeEditConfirmation {
  tool: string;
  /** The final arguments as text: the command, or the file (relative to the root) and its text. */
  summary: string;
}
/** Asks the user, in the main process, to send edited arguments; false: they stay unsent. */
export type ConfirmEdit = (request: ClaudeEditConfirmation) => Promise<boolean>;

export interface ClaudePermissionsOptions {
  /** The session's root, already verified: edited paths must resolve inside it. */
  root: string;
  clean: (text: string) => string;
  write: (line: string) => boolean;
  publish: (requests: ClaudePermission[]) => void;
  /** Test seam for the path checks of edited arguments. */
  editableFs?: EditableFs;
}

export function createClaudePermissions({
  root,
  clean,
  write,
  publish,
  editableFs,
}: ClaudePermissionsOptions) {
  const pending = new Map<string, Pending>();
  const remembered = new Set<string>();
  const update = () => {
    const canRemember = remembered.size < MAX_SESSION_APPROVALS;
    publish([...pending.values()].map(({ view }) => ({ ...view, canRemember })));
  };
  const reply = (wireId: string, response: Reply) =>
    write(
      JSON.stringify({
        type: 'control_response',
        response: { ...response, request_id: wireId },
      }),
    );
  const decide = (wireId: string, response: Decision) =>
    reply(wireId, { subtype: 'success', response });

  return {
    receive(line: { type: string; [key: string]: unknown }): boolean {
      if (line.type !== 'control_request' && line.type !== 'control_cancel_request') return false;
      const envelope = controlEnvelope.safeParse(line);
      if (!envelope.success) return true;
      const wireId = envelope.data.request_id;
      const existing = [...pending.values()].find((entry) => entry.wireId === wireId);
      if (line.type === 'control_cancel_request') {
        if (existing && pending.delete(existing.view.requestId)) update();
        return true;
      }
      if (existing) {
        if (reply(wireId, { subtype: 'error', error: 'Duplicate pending control request ID' })) {
          pending.delete(existing.view.requestId);
          update();
        }
        return true;
      }
      const parsed = toolRequest.safeParse(line.request);
      if (!parsed.success) {
        reply(wireId, { subtype: 'error', error: 'Unsupported or invalid control request' });
        return true;
      }

      const tool = parsed.data;
      const displayTool = clean(tool.tool_name);
      if (
        !displayTool ||
        displayTool.length > 256 ||
        pending.size >= MAX_CLAUDE_PERMISSION_REQUESTS
      ) {
        decide(wireId, deny('Control Center could not display this permission request'));
        return true;
      }
      // Hash the original input, never its redacted display. Matching is deliberately exact.
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([tool.tool_name, tool.input]))
        .digest('hex');
      if (remembered.has(fingerprint)) {
        decide(wireId, allow(tool.input));
        return true;
      }
      const requestId = randomUUID();
      const files = requestFiles(tool, root, clean);
      const view = {
        requestId,
        tool: displayTool,
        ...displayDetails(clean(JSON.stringify(cleanValues(tool.input, clean), null, 2))),
        ...editableView(tool, root, clean),
        ...(files && { files }),
      };
      pending.set(requestId, { wireId, tool, fingerprint, view });
      update();
      return true;
    },
    /**
     * The user's decision. `edit` (only with `approve`): the arguments the user changed, checked
     * again here (schema, kind of the request, path inside the root), then shown whole in the
     * main's native dialog (`confirm`), and the path resolved once more after it: the renderer
     * alone can neither choose nor approve what runs. A
     * dialog cancelled leaves the request open (`cancelled`); no `confirm`, no edit (`failed`).
     * A request answered, cancelled or ended meanwhile is `stale`, even while a path was being
     * checked or the dialog was open: a late decision never reaches the CLI.
     */
    async respond(
      requestId: string,
      choice: ClaudePermissionChoice,
      edit?: ClaudeEditable,
      confirm?: ConfirmEdit,
    ): Promise<ClaudeRespondResult> {
      const request = pending.get(requestId);
      if (!request) return 'stale';
      if (choice === 'session' && remembered.size >= MAX_SESSION_APPROVALS) return 'failed';
      let input = request.tool.input;
      if (edit) {
        if (choice !== 'approve') return 'invalid-edit';
        if (!confirm) return 'failed';
        const summary = claudeEditSummary(edit);
        // shown whole in the dialog, or not sent: the IPC gate refuses longer ones already
        if (summary.length > MAX_CLAUDE_EDIT_CONFIRM_CHARS) return 'invalid-edit';
        const checkedRoot = root as WorkspaceRoot;
        const edited = await editedInput(request, edit, checkedRoot, editableFs);
        if (pending.get(requestId) !== request) return 'stale';
        if (!edited) return 'invalid-edit';
        const yes = await confirm({ tool: request.view.tool, summary }).catch(() => false);
        if (pending.get(requestId) !== request) return 'stale';
        if (!yes) return 'cancelled';
        // The dialog may stay open for minutes: the destination is resolved again, and must be
        // the same file, not only the same path, before Claude receives it (a folder replaced by
        // a junction, a file replaced at the same path, or created where none was, meanwhile).
        const again = await editedInput(request, edit, checkedRoot, editableFs);
        if (pending.get(requestId) !== request) return 'stale';
        if (
          !again ||
          again.input.file_path !== edited.input.file_path ||
          again.target !== edited.target
        )
          return 'invalid-edit';
        input = again.input;
      }
      if (!decide(request.wireId, choice === 'deny' ? deny('Denied by the user') : allow(input)))
        return 'failed';
      if (choice === 'session') remembered.add(request.fingerprint);
      pending.delete(requestId);
      update();
      return 'resolved';
    },
    clear(): void {
      if (pending.size === 0) return;
      pending.clear();
      update();
    },
  };
}
