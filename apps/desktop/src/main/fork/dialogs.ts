// The native confirmation before a branch of a saved session is created (phase 5i.3, ADR 0027).
// A branch writes outside the workspace (a new folder beside the repository) and adds a Git
// branch: the renderer asks for it, the user agrees here, in the main. The dialog names the
// folder and the branch that will be created. Cancel is the default button and the answer to Esc.
// Kept apart from ipc.ts so its safe defaults are tested.
import type { MessageBoxOptions } from 'electron';

/** The index of the button that creates the branch; every other answer creates nothing. */
export const CONFIRM_BUTTON = 1;
const CANCEL_BUTTON = 0;

export interface ForkConfirmRequest {
  /** The saved session's title. */
  title: string;
  /** The turn, counted from 1, and how many the session has. */
  turn: number;
  turns: number;
  /** The source workspace's folder name. */
  source: string;
  /** The new folder, full path: the user sees where files will be written. */
  folder: string;
  branch: string;
  /** The provider of the branch's session and how it gets the conversation. */
  target: 'Claude' | 'Codex';
  context: 'native' | 'export';
}

// One line, printable, of bounded length: a title or a name never fakes a line of the dialog.
const line = (text: string, max = 200) =>
  // eslint-disable-next-line no-control-regex -- control characters are what this removes.
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').slice(0, max);

export function forkDialog(request: ForkConfirmRequest): MessageBoxOptions {
  const context =
    request.context === 'native'
      ? `${request.target} continues the conversation as it was after that turn.`
      : `${request.target} starts a new conversation; you review the earlier turns before they are sent.`;
  return {
    type: 'question',
    buttons: ['Cancel', 'Create branch'],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
    title: 'Branch from here',
    message: `Create a branch of “${line(request.title, 120)}” after turn ${request.turn} of ${request.turns}?`,
    detail: [
      `Folder: ${line(request.folder, 1024)}`,
      `Git branch: ${line(request.branch)}`,
      `Files: as turn ${request.turn} left them in ${line(request.source)}. Files the repository ignores are not copied.`,
      context,
      `The source folder, its branch and its history stay as they are.`,
    ].join('\n'),
  };
}
