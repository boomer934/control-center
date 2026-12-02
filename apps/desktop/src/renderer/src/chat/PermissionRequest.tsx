// A pending permission request (phases 4.3 and 5i.2): what the agent asks to run, with Approve,
// Deny and "Always in this session". For the Claude tools whose arguments the main lets the user
// change (the Bash command; the path and text of Write, Edit and MultiEdit), "Edit arguments"
// opens a form; Approve then sends the changed arguments, which the main checks again and shows
// in a native dialog before Claude receives them. Codex requests stay read-only. The same component shows in the chat dock
// and in the Live inspector, opened from the waiting node of the map.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import {
  claudeEditFitsConfirm,
  MAX_CLAUDE_EDIT_CONFIRM_CHARS,
  type ClaudeEditable,
  type ClaudeEditLock,
  type ClaudePermission,
  type ClaudePermissionChoice,
  type ClaudeRespondResult,
} from '@control-center/ipc-contract/claude';
import { Glyph } from '../ui/icons';
import { Button, Check, TextInput } from '../ui/primitives';
import type { ChatProvider } from './identity';
import './session.css';

const LOCKED: Record<ClaudeEditLock, string> = {
  provider: 'Codex takes no changed arguments: approve or deny the request as it is.',
  redacted:
    'The preview hides secrets or personal paths, so these arguments cannot be edited here.',
  'too-large': 'These arguments are too long to edit here.',
  path: "The file is outside this session's folder, so these arguments cannot be edited.",
};

const REFUSED =
  "The edited arguments were refused. A path must stay inside this session's folder, without links or protected folders such as .git.";

/** What an answer other than `resolved` means, shown under the request the user answered. */
function outcome(
  result: ClaudeRespondResult | undefined,
  choice: ClaudePermissionChoice,
  request: ClaudePermission,
): string {
  switch (result) {
    case 'resolved':
      return '';
    case 'invalid-edit':
      return REFUSED;
    case 'cancelled':
      return 'Not sent: the edited arguments were not confirmed. The request is still open.';
    case 'stale':
      return 'This request is no longer open.';
    case 'failed':
      return choice === 'session' && !request.canRemember
        ? 'This session has reached its approval limit. Choose Approve or Deny.'
        : 'Could not submit the decision. Try again.';
    case undefined:
      return 'Not sent: wait for the current action to finish, then try again.';
  }
}

type StringEdit = { oldString: string; newString: string; replaceAll: boolean };

function valid(edit: ClaudeEditable): boolean {
  const filled = (value: StringEdit) => value.oldString.length > 0;
  switch (edit.kind) {
    case 'bash':
      return edit.command.trim().length > 0;
    case 'write':
      return edit.path.trim().length > 0;
    case 'edit':
      return edit.path.trim().length > 0 && filled(edit);
    case 'multi-edit':
      return edit.path.trim().length > 0 && edit.edits.every(filled);
  }
}

function TextArea({
  id,
  label,
  value,
  onChange,
  rows = 3,
}: {
  id: string;
  label: string;
  value: string;
  onChange(value: string): void;
  rows?: number;
}) {
  return (
    <div className="permission-field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={rows}
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function StringEditFields({
  id,
  value,
  onChange,
  label,
}: {
  id: string;
  value: StringEdit;
  onChange(value: StringEdit): void;
  label?: string;
}) {
  return (
    <fieldset className="permission-edit-pair">
      {label && <legend>{label}</legend>}
      <TextArea
        id={`${id}-old`}
        label="Replace"
        value={value.oldString}
        onChange={(oldString) => onChange({ ...value, oldString })}
      />
      <TextArea
        id={`${id}-new`}
        label="With"
        value={value.newString}
        onChange={(newString) => onChange({ ...value, newString })}
      />
      <span className="permission-check">
        <Check
          checked={value.replaceAll}
          onChange={(replaceAll) => onChange({ ...value, replaceAll })}
          label="Replace every match"
        />
        <span aria-hidden="true">Replace every match</span>
      </span>
    </fieldset>
  );
}

function EditForm({
  id,
  value,
  onChange,
}: {
  id: string;
  value: ClaudeEditable;
  onChange(value: ClaudeEditable): void;
}) {
  if (value.kind === 'bash')
    return (
      <TextArea
        id={`${id}-command`}
        label="Command"
        value={value.command}
        onChange={(command) => onChange({ ...value, command })}
      />
    );
  const path = (
    <div className="permission-field">
      <label htmlFor={`${id}-path`}>File (inside the session folder)</label>
      <TextInput
        id={`${id}-path`}
        value={value.path}
        spellCheck={false}
        onChange={(event) => onChange({ ...value, path: event.target.value })}
      />
    </div>
  );
  let rest: ReactNode;
  if (value.kind === 'write')
    rest = (
      <TextArea
        id={`${id}-content`}
        label="Content"
        rows={6}
        value={value.content}
        onChange={(content) => onChange({ ...value, content })}
      />
    );
  else if (value.kind === 'edit')
    rest = (
      <StringEditFields
        id={`${id}-edit`}
        value={value}
        onChange={(next) => onChange({ ...value, ...next })}
      />
    );
  else
    rest = value.edits.map((edit, index) => (
      <StringEditFields
        // the list never changes length: the index is the edit's identity
        key={index}
        id={`${id}-edit-${index}`}
        label={`Change ${index + 1} of ${value.edits.length}`}
        value={edit}
        onChange={(next) =>
          onChange({
            ...value,
            edits: value.edits.map((item, at) => (at === index ? next : item)),
          })
        }
      />
    ));
  return (
    <>
      {path}
      {rest}
    </>
  );
}

export function PermissionRequest({
  request,
  provider,
  pending,
  respond,
  argumentsId,
  className = 'session-permission',
}: {
  request: ClaudePermission;
  provider: ChatProvider;
  pending: boolean;
  respond(
    choice: ClaudePermissionChoice,
    edit?: ClaudeEditable,
  ): Promise<ClaudeRespondResult | undefined>;
  /** The id of the arguments preview, for the dock's focus on "Show session". */
  argumentsId?: string;
  className?: string;
}) {
  const reduce = useReducedMotion();
  const id = useId();
  const heading = `${id}-title`;
  const [draft, setDraft] = useState<ClaudeEditable>();
  const [status, setStatus] = useState('');
  const editing = draft !== undefined;
  const form = useRef<HTMLDivElement>(null);
  /** Focus (and so scroll into view) the first field: on opening the form, and after a refusal. */
  const focusFirst = () =>
    form.current?.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: false });
  useEffect(() => {
    if (editing) focusFirst();
  }, [editing]);
  const changed = editing && JSON.stringify(draft) !== JSON.stringify(request.editable);
  // the main shows the edited arguments whole before sending them: past its limit, nothing goes
  // (cheap past the limit: the text is not built for arguments already longer)
  const tooLong = editing && !claudeEditFitsConfirm(draft);
  const canApprove = !editing || (valid(draft) && !tooLong);

  async function decide(choice: ClaudePermissionChoice) {
    setStatus('');
    const result = await respond(choice, choice === 'approve' && changed ? draft : undefined).catch(
      () => 'failed' as const,
    );
    setStatus(outcome(result, choice, request));
    if (result === 'invalid-edit' || result === 'cancelled') focusFirst();
  }

  return (
    <motion.section
      className={className}
      aria-labelledby={heading}
      data-testid="permission-request"
      initial={reduce ? false : { opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
    >
      <h3 id={heading}>
        <span className="session-permission-mark" aria-hidden="true">
          <Glyph name="s-waiting" />
        </span>
        <span>
          Allow <b>{request.tool}</b>?
        </span>
      </h3>
      {editing ? (
        <div className="permission-edit" role="group" aria-label="Edit arguments" ref={form}>
          <EditForm id={id} value={draft} onChange={setDraft} />
        </div>
      ) : (
        <>
          <pre id={argumentsId} tabIndex={0} aria-label="Tool arguments">
            {request.details}
          </pre>
          {request.truncated && (
            <p className="shell-muted">
              Approval includes the arguments omitted from this preview.
            </p>
          )}
        </>
      )}
      {tooLong && (
        <p className="permission-status">
          Too long to confirm: the edited arguments must fit in{' '}
          {MAX_CLAUDE_EDIT_CONFIRM_CHARS.toLocaleString('en')} characters as the confirmation shows
          them.
        </p>
      )}
      {/* right under the form: a refused edit shows next to the fields it is about */}
      <p role="status" className="permission-status">
        {status}
      </p>
      {request.locked && <p className="shell-muted">{LOCKED[request.locked]}</p>}
      <div className="session-actions">
        <Button
          variant="primary"
          disabled={pending || !canApprove}
          onClick={() => void decide('approve')}
        >
          {changed ? 'Approve edited' : 'Approve'}
        </Button>
        <Button disabled={pending} onClick={() => void decide('deny')}>
          Deny
        </Button>
        {request.canRemember && !changed && (
          <Button
            variant="ghost"
            disabled={pending}
            onClick={() => void decide('session')}
            aria-describedby={`${id}-scope`}
          >
            Always in this session
          </Button>
        )}
        {request.editable &&
          (editing ? (
            <Button
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setDraft(undefined);
                setStatus('');
              }}
            >
              Discard edits
            </Button>
          ) : (
            <Button variant="ghost" disabled={pending} onClick={() => setDraft(request.editable)}>
              Edit arguments
            </Button>
          ))}
      </div>
      {request.canRemember && !changed && (
        <p id={`${id}-scope`} className="shell-muted">
          {provider === 'codex'
            ? 'Applies to the scope shown in the request.'
            : 'Applies to this exact tool and arguments.'}
        </p>
      )}
      {changed && (
        <p className="shell-muted">
          You confirm the final arguments in a dialog, then Claude runs them once. The original
          request is not remembered.
        </p>
      )}
    </motion.section>
  );
}
