import { describe, expect, it } from 'vitest';
import { DOCKER_ACTIONS } from '@control-center/ipc-contract';
import { CONFIRM_BUTTON, containerActionDialog, enableContainerActionsDialog } from './dialogs';

const dialogs = [
  ...DOCKER_ACTIONS.map((action) =>
    containerActionDialog({
      action,
      name: 'shop-web-1',
      image: 'node:22-alpine',
      state: 'running',
    }),
  ),
  enableContainerActionsDialog(),
];

describe('infra confirmations', () => {
  it('focus Cancel and answer Esc with Cancel, so Enter never confirms', () => {
    for (const options of dialogs) {
      expect(options.buttons?.[options.defaultId ?? -1]).toBe('Cancel');
      expect(options.cancelId).toBe(options.defaultId);
      expect(CONFIRM_BUTTON).not.toBe(options.defaultId);
      expect(options.buttons?.[CONFIRM_BUTTON]).not.toBe('Cancel');
      expect(options.buttons).toHaveLength(2);
      expect(options.noLink).toBe(true);
    }
  });

  it('name the container, its image, its state and what the action does', () => {
    const options = containerActionDialog({
      action: 'restart',
      name: 'shop-web-1',
      image: 'node:22-alpine',
      state: 'running',
    });
    expect(options.message).toBe('Restart the container shop-web-1?');
    expect(options.detail).toContain('Image: node:22-alpine');
    expect(options.detail).toContain('State now: running');
    expect(options.buttons?.[CONFIRM_BUTTON]).toBe('Restart container');
  });
});
