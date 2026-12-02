// The native confirmation before arguments the user edited reach Claude (phase 5i.2, ADR 0026).
// The renderer chooses the new arguments, so it must not also be the proof that the user wants
// them: the main shows the final arguments and only a deliberate choice of the second button sends
// them. Cancel is the default button and the answer to Esc. Kept apart from ipc.ts so its safe
// defaults are tested.
import type { MessageBoxOptions } from 'electron';
import type { EditConfirmRequest } from '../agents/service';

/** The index of the button that sends the edited arguments; every other answer keeps them. */
export const CONFIRM_BUTTON = 1;
const CANCEL_BUTTON = 0;
/** The arguments are shown whole up to this length; past it, the dialog says how much is left. */
export const MAX_SHOWN = 4000;

export function editDialog(request: EditConfirmRequest): MessageBoxOptions {
  const { tool, summary, worktree } = request;
  const shown =
    summary.length > MAX_SHOWN
      ? `${summary.slice(0, MAX_SHOWN)}\n… and ${summary.length - MAX_SHOWN} more characters, sent as you wrote them.`
      : summary;
  const place = worktree.branch ? `${worktree.name} (${worktree.branch})` : worktree.name;
  return {
    type: 'warning',
    buttons: ['Cancel', 'Send edited'],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
    title: 'Edited arguments',
    message: `Let Claude run ${tool} with your edited arguments in ${place}?`,
    detail: `${shown}\n\nClaude runs exactly this, once, with your account's rights.`,
  };
}
