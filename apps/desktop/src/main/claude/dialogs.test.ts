import { MAX_CLAUDE_EDIT_CONFIRM_CHARS } from '@control-center/ipc-contract/claude';
import { describe, expect, it } from 'vitest';
import { CONFIRM_BUTTON, editDialog } from './dialogs';

const worktree = { kind: 'worktree' as const, name: 'ClaudeTree', branch: 'main' };

describe('editDialog (phase 5i.2)', () => {
  it('shows the final arguments and defaults to Cancel', () => {
    const options = editDialog({ tool: 'Bash', summary: 'echo edited', worktree });
    expect(options.message).toBe(
      'Let Claude run Bash with your edited arguments in ClaudeTree (main)?',
    );
    expect(options.detail).toContain('echo edited');
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.buttons?.[CONFIRM_BUTTON]).toBe('Send edited');
  });

  it('shows the longest arguments the contract allows whole', () => {
    const summary = `${'x'.repeat(MAX_CLAUDE_EDIT_CONFIRM_CHARS - 1)}!`;
    const options = editDialog({
      tool: 'Write',
      summary,
      worktree: { kind: 'worktree', name: 'w', branch: null },
    });
    expect(options.detail).toContain(summary);
    expect(options.message).toContain(' in w?');
  });
});
