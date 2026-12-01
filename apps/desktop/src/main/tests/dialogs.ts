// The native confirmation before a test suite runs for the first time in a workspace, or after its
// command changed (phase 5i.1, ADR 0025). Kept apart from ipc.ts so its safe defaults are tested:
// Cancel is the default button and the answer to Esc; only a deliberate choice of the second
// button allows the suite.
import type { MessageBoxOptions } from 'electron';
import type { TestConfirmRequest } from './service';

/** The index of the button that allows the suite; every other answer refuses. */
export const CONFIRM_BUTTON = 1;
const CANCEL_BUTTON = 0;
/** The command is shown whole up to this length (longer scripts are never offered). */
const MAX_SHOWN = 1000;

export function testSuiteDialog(request: TestConfirmRequest): MessageBoxOptions {
  const { suite, worktree, runner } = request;
  const command =
    suite.kind === 'npm'
      ? `This command runs, with ${runner} (its "pre" and "post" scripts do not run):\n${suite.command.slice(0, MAX_SHOWN)}`
      : `pytest runs the tests it finds in this folder, with ${runner}.`;
  return {
    type: 'warning',
    buttons: ['Cancel', 'Allow suite'],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
    title: 'Run tests',
    message: `Allow "${suite.label}" in ${worktree}?`,
    detail: `${command}\n\nIt is code of this project and runs with your account's rights. Control Center remembers your yes for this workspace until the command or the program that runs it changes.`,
  };
}
