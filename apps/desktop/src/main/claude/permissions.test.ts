import { makeTextCleaner } from '@control-center/event-schema';
import {
  ClaudePermissionSchema,
  MAX_CLAUDE_EDIT_CONFIRM_CHARS,
  MAX_CLAUDE_PERMISSION_DETAILS,
  type ClaudePermission,
} from '@control-center/ipc-contract/claude';
import { describe, expect, it, vi } from 'vitest';
import type { EditableFs } from '../workspace/paths';
import { createClaudePermissions as create, type ConfirmEdit } from './permissions';

const ROOT = 'C:\\ws';
const createClaudePermissions = (
  clean: (text: string) => string,
  write: (line: string) => boolean,
  publish: (requests: unknown[]) => void,
) => create({ root: ROOT, clean, write, publish });

/** A file system where nothing under the root exists yet, except the links named. */
function fakeFs(links: string[] = []): EditableFs {
  return {
    lstat: async (file) => {
      if (links.includes(file))
        return {
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
          nlink: 1,
        };
      if (file === ROOT)
        return {
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
          nlink: 1,
        };
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    realpath: async (file) => file,
  };
}

const toolCall = (requestId: string, tool_name: string, input: Record<string, unknown>) => ({
  type: 'control_request',
  request_id: requestId,
  request: { subtype: 'can_use_tool', tool_name, input },
});

function harness(clean: (text: string) => string = (text) => text, fs = fakeFs()) {
  const write = vi.fn<(line: string) => boolean>(() => true);
  const publish = vi.fn<(requests: ClaudePermission[]) => void>();
  const inner = create({ root: ROOT, clean, write, publish, editableFs: fs });
  // the main's native dialog: yes unless a test says otherwise
  const confirm = vi.fn<ConfirmEdit>(async () => true);
  const permissions = {
    ...inner,
    respond: (...args: Parameters<typeof inner.respond>) =>
      inner.respond(args[0], args[1], args[2], args[3] ?? confirm),
  };
  return {
    permissions,
    inner,
    confirm,
    write,
    last: () => publish.mock.lastCall?.[0] ?? [],
    sent: () => JSON.parse(write.mock.lastCall?.[0] ?? '{}').response?.response,
  };
}

describe('edited arguments (phase 5i.2)', () => {
  it('offers the Bash command and sends the edited one with the other arguments kept', async () => {
    const h = harness();
    h.permissions.receive(toolCall('w', 'Bash', { command: 'echo one', description: 'Say one' }));
    const [request] = h.last();
    expect(ClaudePermissionSchema.parse(request).editable).toEqual({
      kind: 'bash',
      command: 'echo one',
    });
    expect(
      await h.permissions.respond(request!.requestId, 'approve', {
        kind: 'bash',
        command: 'echo two',
      }),
    ).toBe('resolved');
    expect(h.sent()).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'echo two', description: 'Say one' },
    });
    expect(h.last()).toEqual([]);
  });

  it('keeps text the cleaner would change read-only', async () => {
    const h = harness(makeTextCleaner(ROOT));
    h.permissions.receive(toolCall('w', 'Bash', { command: 'echo password=sensitive-value' }));
    const [request] = h.last();
    expect(request!.editable).toBeUndefined();
    expect(request!.locked).toBe('redacted');
    expect(
      await h.permissions.respond(request!.requestId, 'approve', {
        kind: 'bash',
        command: 'echo password=<redacted:assignment>',
      }),
    ).toBe('invalid-edit');
    expect(h.write).not.toHaveBeenCalled();
    // the request stays open: the user can still approve the original or deny it
    expect(await h.permissions.respond(request!.requestId, 'approve')).toBe('resolved');
    expect(h.sent().updatedInput).toEqual({ command: 'echo password=sensitive-value' });
  });

  it('shows a Write path relative to the root and resolves an edited one inside it', async () => {
    const h = harness();
    h.permissions.receive(
      toolCall('w', 'Write', { file_path: `${ROOT}\\src\\a.ts`, content: 'one' }),
    );
    const [request] = h.last();
    expect(request!.editable).toEqual({ kind: 'write', path: 'src/a.ts', content: 'one' });
    const id = request!.requestId;
    for (const path of ['../out.ts', 'C:\\other\\a.ts', '.git/hooks/pre-commit', 'src/.claude/x']) {
      expect(
        await h.permissions.respond(id, 'approve', { kind: 'write', path, content: 'x' }),
      ).toBe('invalid-edit');
    }
    expect(h.write).not.toHaveBeenCalled();
    expect(
      await h.permissions.respond(id, 'approve', {
        kind: 'write',
        path: 'src/b.ts',
        content: 'two',
      }),
    ).toBe('resolved');
    expect(h.sent().updatedInput).toEqual({ file_path: `${ROOT}\\src\\b.ts`, content: 'two' });
  });

  it('refuses an edited path that passes through a link', async () => {
    const h = harness(undefined, fakeFs([`${ROOT}\\linked`]));
    h.permissions.receive(toolCall('w', 'Write', { file_path: `${ROOT}\\a.ts`, content: 'one' }));
    const id = h.last()[0]!.requestId;
    expect(
      await h.permissions.respond(id, 'approve', {
        kind: 'write',
        path: 'linked/a.ts',
        content: 'one',
      }),
    ).toBe('invalid-edit');
  });

  it('keeps a file outside the root read-only', () => {
    const h = harness();
    h.permissions.receive(
      toolCall('w', 'Edit', {
        file_path: 'C:\\other\\a.ts',
        old_string: 'a',
        new_string: 'b',
      }),
    );
    expect(h.last()[0]).toMatchObject({ locked: 'path' });
    expect(h.last()[0]!.editable).toBeUndefined();
  });

  it('sends Edit and MultiEdit changes in the CLI form', async () => {
    const h = harness();
    h.permissions.receive(
      toolCall('edit', 'Edit', {
        file_path: `${ROOT}\\a.ts`,
        old_string: 'a',
        new_string: 'b',
      }),
    );
    const edit = h.last()[0]!;
    expect(edit.editable).toEqual({
      kind: 'edit',
      path: 'a.ts',
      oldString: 'a',
      newString: 'b',
      replaceAll: false,
    });
    expect(
      await h.permissions.respond(edit.requestId, 'approve', {
        kind: 'edit',
        path: 'a.ts',
        oldString: 'a',
        newString: 'c',
        replaceAll: true,
      }),
    ).toBe('resolved');
    expect(h.sent().updatedInput).toEqual({
      file_path: `${ROOT}\\a.ts`,
      old_string: 'a',
      new_string: 'c',
      replace_all: true,
    });

    h.permissions.receive(
      toolCall('multi', 'MultiEdit', {
        file_path: `${ROOT}\\a.ts`,
        edits: [{ old_string: 'x', new_string: 'y' }],
      }),
    );
    const multi = h.last()[0]!;
    // a different kind does not fit the request
    expect(
      await h.permissions.respond(multi.requestId, 'approve', {
        kind: 'bash',
        command: 'rm -rf .',
      }),
    ).toBe('invalid-edit');
    expect(
      await h.permissions.respond(multi.requestId, 'approve', {
        kind: 'multi-edit',
        path: 'a.ts',
        edits: [{ oldString: 'x', newString: 'z', replaceAll: false }],
      }),
    ).toBe('resolved');
    expect(h.sent().updatedInput).toEqual({
      file_path: `${ROOT}\\a.ts`,
      edits: [{ old_string: 'x', new_string: 'z', replace_all: false }],
    });
  });

  it('offers nothing to edit for other tools, and no edit with deny', async () => {
    const h = harness();
    h.permissions.receive(toolCall('w', 'WebFetch', { url: 'https://example.com' }));
    const [request] = h.last();
    expect(request!.editable).toBeUndefined();
    expect(request!.locked).toBeUndefined();
    expect(
      await h.permissions.respond(request!.requestId, 'approve', { kind: 'bash', command: 'x' }),
    ).toBe('invalid-edit');
    h.permissions.receive(toolCall('b', 'Bash', { command: 'ls' }));
    const bash = h.last().find((item) => item.tool === 'Bash')!;
    expect(
      await h.permissions.respond(bash.requestId, 'deny', { kind: 'bash', command: 'pwd' }),
    ).toBe('invalid-edit');
  });

  it('checks the file of a write even when only its text changed', async () => {
    const h = harness(undefined, fakeFs([`${ROOT}\\linked`]));
    // shown as inside the folder, but reached through a link (a junction out of the worktree)
    h.permissions.receive(
      toolCall('w', 'Write', { file_path: `${ROOT}\\linked\\a.ts`, content: 'one' }),
    );
    const linked = h.last()[0]!;
    expect(linked.editable).toMatchObject({ path: 'linked/a.ts' });
    expect(
      await h.permissions.respond(linked.requestId, 'approve', {
        kind: 'write',
        path: 'linked/a.ts',
        content: 'two',
      }),
    ).toBe('invalid-edit');
    h.permissions.receive(
      toolCall('g', 'Edit', {
        file_path: `${ROOT}\\.git\\config`,
        old_string: 'a',
        new_string: 'b',
      }),
    );
    const git = h.last().find((item) => item.requestId !== linked.requestId)!;
    expect(
      await h.permissions.respond(git.requestId, 'approve', {
        kind: 'edit',
        path: '.git/config',
        oldString: 'a',
        newString: 'c',
        replaceAll: false,
      }),
    ).toBe('invalid-edit');
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    // the originals can still be approved or denied as Claude asked them
    expect(await h.permissions.respond(git.requestId, 'deny')).toBe('resolved');
  });

  it('keeps the number of MultiEdit changes and their other fields', async () => {
    const h = harness();
    h.permissions.receive(
      toolCall('m', 'MultiEdit', {
        file_path: `${ROOT}\\a.ts`,
        edits: [
          { old_string: 'x', new_string: 'y', note: 'kept' },
          { old_string: 'p', new_string: 'q' },
        ],
      }),
    );
    const id = h.last()[0]!.requestId;
    const change = { oldString: 'x', newString: 'z', replaceAll: false };
    for (const edits of [[change], [change, change, change]])
      expect(
        await h.permissions.respond(id, 'approve', { kind: 'multi-edit', path: 'a.ts', edits }),
      ).toBe('invalid-edit');
    expect(
      await h.permissions.respond(id, 'approve', {
        kind: 'multi-edit',
        path: 'a.ts',
        edits: [change, { oldString: 'p', newString: 'r', replaceAll: true }],
      }),
    ).toBe('resolved');
    expect(h.sent().updatedInput.edits).toEqual([
      { old_string: 'x', new_string: 'z', replace_all: false, note: 'kept' },
      { old_string: 'p', new_string: 'r', replace_all: true },
    ]);
  });

  it('sends edited arguments only after the main confirms them', async () => {
    const h = harness();
    h.permissions.receive(toolCall('w', 'Bash', { command: 'echo one' }));
    const id = h.last()[0]!.requestId;
    const edit = { kind: 'bash' as const, command: 'echo two' };
    // no dialog to ask: the edit never reaches Claude
    expect(await h.inner.respond(id, 'approve', edit)).toBe('failed');
    h.confirm.mockResolvedValueOnce(false);
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('cancelled');
    expect(h.confirm).toHaveBeenLastCalledWith({
      tool: 'Bash',
      summary: 'Command (8 characters):\n│ echo two',
    });
    h.confirm.mockRejectedValueOnce(new Error('no window'));
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('cancelled');
    expect(h.write).not.toHaveBeenCalled();
    // the request stayed open through all of it
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('resolved');
    expect(h.sent().updatedInput).toEqual({ command: 'echo two' });
  });

  it('drops a decision whose request closed while the dialog was open', async () => {
    const h = harness();
    h.permissions.receive(toolCall('w', 'Bash', { command: 'echo one' }));
    const id = h.last()[0]!.requestId;
    let yes!: (value: boolean) => void;
    h.confirm.mockReturnValueOnce(new Promise<boolean>((resolve) => (yes = resolve)));
    const answer = h.permissions.respond(id, 'approve', { kind: 'bash', command: 'echo two' });
    await vi.waitFor(() => expect(h.confirm).toHaveBeenCalled());
    h.permissions.clear();
    yes(true);
    expect(await answer).toBe('stale');
    expect(h.write).not.toHaveBeenCalled();
  });

  it('edits only what the dialog can show whole', async () => {
    const h = harness();
    const long = 'x'.repeat(MAX_CLAUDE_EDIT_CONFIRM_CHARS);
    h.permissions.receive(toolCall('w', 'Write', { file_path: `${ROOT}\\a.ts`, content: long }));
    expect(h.last()[0]).toMatchObject({ locked: 'too-large' });
    h.permissions.receive(toolCall('b', 'Bash', { command: 'echo one' }));
    const bash = h.last().find((item) => item.tool === 'Bash')!;
    expect(
      await h.permissions.respond(bash.requestId, 'approve', { kind: 'bash', command: long + '!' }),
    ).toBe('invalid-edit');
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('resolves the destination again after the dialog', async () => {
    const links: string[] = [];
    const h = harness(undefined, fakeFs(links));
    h.permissions.receive(
      toolCall('w', 'Write', { file_path: `${ROOT}\\src\\a.ts`, content: '1' }),
    );
    const id = h.last()[0]!.requestId;
    // while the dialog is open, the folder becomes a junction out of the worktree
    h.confirm.mockImplementationOnce(async () => {
      links.push(`${ROOT}\\src`);
      return true;
    });
    const edit = { kind: 'write' as const, path: 'src/a.ts', content: '2' };
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('invalid-edit');
    expect(h.write).not.toHaveBeenCalled();
    links.length = 0;
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('resolved');
  });

  it('sends nothing if another file took the destination while the dialog was open', async () => {
    // files by path, each with its own file index: replacing one gives a new index
    const entries = new Map<string, { dir: boolean; ino: number }>([[ROOT, { dir: true, ino: 1 }]]);
    let next = 10;
    const fs: EditableFs = {
      lstat: async (file) => {
        const entry = entries.get(file);
        if (!entry) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return {
          isSymbolicLink: () => false,
          isDirectory: () => entry.dir,
          isFile: () => !entry.dir,
          nlink: 1,
          dev: 7,
          ino: entry.ino,
        };
      },
      realpath: async (file) => file,
    };
    const h = harness(undefined, fs);
    const target = `${ROOT}\\a.ts`;
    entries.set(target, { dir: false, ino: next++ });
    h.permissions.receive(toolCall('w', 'Write', { file_path: target, content: '1' }));
    const id = h.last()[0]!.requestId;
    const edit = { kind: 'write' as const, path: 'a.ts', content: '2' };
    // the file is replaced at the same path (renamed over, deleted and recreated)
    h.confirm.mockImplementationOnce(async () => {
      entries.set(target, { dir: false, ino: next++ });
      return true;
    });
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('invalid-edit');
    // a new file was to be created, and one appears meanwhile
    entries.delete(target);
    h.confirm.mockImplementationOnce(async () => {
      entries.set(target, { dir: false, ino: next++ });
      return true;
    });
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('invalid-edit');
    // the file disappears meanwhile
    h.confirm.mockImplementationOnce(async () => {
      entries.delete(target);
      return true;
    });
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('invalid-edit');
    expect(h.write).not.toHaveBeenCalled();
    // the same file, before and after: sent
    expect(await h.permissions.respond(id, 'approve', edit)).toBe('resolved');
    expect(h.sent().updatedInput).toMatchObject({ file_path: target, content: '2' });
  });

  it('names the file a request writes, for the inspector of the map', () => {
    const h = harness(makeTextCleaner(ROOT));
    h.permissions.receive(
      toolCall('w', 'Write', { file_path: `${ROOT}\\src\\a.ts`, content: "import './b.ts'" }),
    );
    h.permissions.receive(toolCall('o', 'Write', { file_path: 'C:\\other\\a.ts', content: '' }));
    h.permissions.receive(toolCall('b', 'Bash', { command: 'cat src/a.ts' }));
    // a notebook is named by `notebook_path`
    h.permissions.receive(
      toolCall('n', 'NotebookEdit', { notebook_path: `${ROOT}\\nb\\x.ipynb`, new_source: '' }),
    );
    // a sibling folder that differs from the root only in case is another folder
    h.permissions.receive(toolCall('c', 'Write', { file_path: 'C:\\WS\\a.ts', content: '' }));
    expect(h.last().map((item) => item.files)).toEqual([
      ['src/a.ts'],
      undefined,
      undefined,
      ['nb/x.ipynb'],
      undefined,
    ]);
  });

  it('cleans each value of the preview before it becomes JSON', () => {
    const h = harness(makeTextCleaner(ROOT));
    // in the JSON text the backslashes are doubled: the root would no longer be recognised
    h.permissions.receive(toolCall('w', 'Bash', { command: `type ${ROOT}\\notes.txt` }));
    const [request] = h.last();
    expect(request!.locked).toBe('redacted');
    expect(request!.details).not.toContain('ws');
  });

  it('drops a decision whose request closed while its path was checked', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fs = fakeFs();
    const slow: EditableFs = {
      ...fs,
      lstat: async (file) => {
        await gate;
        return fs.lstat(file);
      },
    };
    const h = harness(undefined, slow);
    h.permissions.receive(toolCall('w', 'Write', { file_path: `${ROOT}\\a.ts`, content: 'one' }));
    const id = h.last()[0]!.requestId;
    const answer = h.permissions.respond(id, 'approve', {
      kind: 'write',
      path: 'b.ts',
      content: 'two',
    });
    // the turn ends (or the CLI cancels) before the check finishes
    h.permissions.clear();
    release();
    expect(await answer).toBe('stale');
    expect(h.write).not.toHaveBeenCalled();
  });
});

const ask = (requestId: string, command: string) => ({
  type: 'control_request',
  request_id: requestId,
  request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command } },
});

describe('Claude control permissions', () => {
  it('matches approvals against original arguments and keeps secrets out of the display', async () => {
    const write = vi.fn<(line: string) => boolean>(() => true);
    const publish = vi.fn();
    const permissions = createClaudePermissions(makeTextCleaner(''), write, publish);
    const first = 'echo password=first-sensitive-value';
    permissions.receive(ask('first', first));
    const request = publish.mock.lastCall?.[0]?.[0];
    expect(request.details).toContain('<redacted:assignment>');
    expect(request.details).not.toContain('first-sensitive-value');
    expect(await permissions.respond(request.requestId, 'session')).toBe('resolved');
    permissions.clear();
    permissions.receive(ask('second', first));
    expect(JSON.parse(write.mock.lastCall?.[0] ?? '{}')).toMatchObject({
      response: { request_id: 'second', response: { updatedInput: { command: first } } },
    });
    permissions.receive(ask('different', 'echo password=other-sensitive-value'));
    expect(write).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall?.[0]).toHaveLength(1);

    const nextSession = createClaudePermissions(makeTextCleaner(''), write, publish);
    nextSession.receive(ask('new-session', first));
    expect(write).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall?.[0]).toHaveLength(1);
  });

  it('truncates large details while approving the original input exactly once', async () => {
    const write = vi.fn<(line: string) => boolean>(() => true);
    const publish = vi.fn();
    const permissions = createClaudePermissions((text) => text, write, publish);
    const command = 'x'.repeat(MAX_CLAUDE_PERMISSION_DETAILS + 20);
    permissions.receive(ask('long', command));
    const request = ClaudePermissionSchema.parse(publish.mock.lastCall?.[0]?.[0]);
    expect(request.truncated).toBe(true);
    const fullLength = JSON.stringify({ command }, null, 2).length;
    expect(request.details).toHaveLength(MAX_CLAUDE_PERMISSION_DETAILS);
    expect(request.details.endsWith(`… (truncated, ${fullLength} chars)`)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(await permissions.respond(request.requestId, 'approve')).toBe('resolved');
    expect(await permissions.respond(request.requestId, 'deny')).toBe('stale');
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
      response: { request_id: 'long', response: { updatedInput: { command } } },
    });
  });

  it('rejects duplicate pending wire IDs with a control error', async () => {
    const write = vi.fn<(line: string) => boolean>(() => true);
    const publish = vi.fn();
    const permissions = createClaudePermissions((text) => text, write, publish);
    permissions.receive(ask('same', 'echo first'));
    const request = ClaudePermissionSchema.parse(publish.mock.lastCall?.[0]?.[0]);
    permissions.receive(ask('same', 'echo duplicate'));
    expect(publish).toHaveBeenLastCalledWith([]);
    expect(await permissions.respond(request.requestId, 'approve')).toBe('stale');
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
      type: 'control_response',
      response: { request_id: 'same', subtype: 'error' },
    });
  });

  it('refreshes pending decisions when remembered approvals reach the limit', async () => {
    const publish = vi.fn();
    const permissions = createClaudePermissions(
      (text) => text,
      () => true,
      publish,
    );
    for (let i = 0; i < 127; i++) {
      permissions.receive(ask(`wire-${i}`, `echo ${i}`));
      expect(await permissions.respond(publish.mock.lastCall?.[0]?.[0]?.requestId, 'session')).toBe(
        'resolved',
      );
    }
    permissions.receive(ask('last-rule', 'echo last rule'));
    permissions.receive(ask('still-open', 'echo still open'));
    const [last, remaining] = publish.mock.lastCall?.[0] ?? [];
    expect(remaining.canRemember).toBe(true);
    expect(await permissions.respond(last.requestId, 'session')).toBe('resolved');
    expect(publish).toHaveBeenLastCalledWith([{ ...remaining, canRemember: false }]);
    expect(await permissions.respond(remaining.requestId, 'session')).toBe('failed');
    expect(await permissions.respond(remaining.requestId, 'approve')).toBe('resolved');
  });

  it('rejects stale UI decisions when the CLI cancels or reuses its wire ID', async () => {
    const write = vi.fn(() => true);
    const publish = vi.fn();
    const permissions = createClaudePermissions((text) => text, write, publish);
    permissions.receive(ask('wire-id', 'echo first'));
    const staleId = publish.mock.lastCall?.[0]?.[0]?.requestId;
    permissions.receive({ type: 'control_cancel_request', request_id: 'wire-id' });
    expect(publish).toHaveBeenLastCalledWith([]);
    permissions.receive(ask('wire-id', 'echo second'));
    expect(await permissions.respond(staleId, 'approve')).toBe('stale');
    expect(write).not.toHaveBeenCalled();
  });
});
