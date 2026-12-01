// The native confirmations of Settings › Infra and of the container actions (phase 6.0, ADR 0024),
// kept apart from ipc.ts so their safe defaults are tested. Cancel is the default button (focused
// when the dialog opens, so Enter picks it) and the answer to Esc; only a click or a deliberate
// move to the second button confirms.
import type { MessageBoxOptions } from 'electron';
import type { ContainerActionRequest } from './docker-service';

/** The index of the button that confirms; every other answer, Esc and Enter included, refuses. */
export const CONFIRM_BUTTON = 1;
const CANCEL_BUTTON = 0;

type Dialog = Omit<MessageBoxOptions, 'signal'>;

const ACTION_VERB = { start: 'Start', stop: 'Stop', restart: 'Restart' } as const;
const ACTION_DETAIL = {
  start: 'Docker starts the container with its saved configuration.',
  stop: 'Docker asks the container to stop and kills it after 10 seconds. Anything it serves goes away until it is started again.',
  restart:
    'Docker stops the container (killing it after 10 seconds) and starts it again. Open connections are dropped.',
} as const;

const safeDefaults = (confirm: string) => ({
  type: 'warning' as const,
  buttons: ['Cancel', confirm],
  defaultId: CANCEL_BUTTON,
  cancelId: CANCEL_BUTTON,
  noLink: true,
});

export function containerActionDialog(request: ContainerActionRequest): Dialog {
  const verb = ACTION_VERB[request.action];
  return {
    ...safeDefaults(`${verb} container`),
    title: `${verb} container`,
    message: `${verb} the container ${request.name}?`,
    detail: `Image: ${request.image}\nState now: ${request.state}\n\n${ACTION_DETAIL[request.action]}`,
  };
}

export function enableContainerActionsDialog(): Dialog {
  return {
    ...safeDefaults('Allow container actions'),
    title: 'Allow container actions',
    message: 'Allow Control Center to start, stop and restart Docker containers?',
    detail:
      'Every action still asks you first, in a dialog like this one. You can turn this off again in Settings › Infra.',
  };
}
