import { describe, expect, it } from 'vitest';
import { CONFIRM_BUTTON, editDialog, MAX_SHOWN } from './dialogs';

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

  it('says how much of a long text it leaves out', () => {
    const summary = 'x'.repeat(MAX_SHOWN + 10);
    const options = editDialog({
      tool: 'Write',
      summary,
      worktree: { kind: 'worktree', name: 'w', branch: null },
    });
    expect(options.detail).toContain('… and 10 more characters');
    expect(options.message).toContain(' in w?');
  });
});
