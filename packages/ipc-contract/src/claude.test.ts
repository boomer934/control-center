import { describe, expect, it } from 'vitest';
import {
  claudeEditSummary,
  ClaudeRespondSchema,
  MAX_CLAUDE_EDIT_CHARS,
  MAX_CLAUDE_EDIT_CONFIRM_CHARS,
} from './claude';
import { CodexRespondSchema } from './codex';

const base = {
  id: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
  requestId: '16fd2706-8baf-433b-82eb-8c7fada847da',
};

describe('permission decisions with edited arguments (phase 5i.2)', () => {
  it('accepts an edit only with approve', () => {
    const edit = { kind: 'bash', command: 'echo two' } as const;
    expect(ClaudeRespondSchema.safeParse({ ...base, choice: 'approve', edit }).success).toBe(true);
    expect(ClaudeRespondSchema.safeParse({ ...base, choice: 'deny', edit }).success).toBe(false);
    expect(ClaudeRespondSchema.safeParse({ ...base, choice: 'session', edit }).success).toBe(false);
    expect(ClaudeRespondSchema.safeParse({ ...base, choice: 'deny' }).success).toBe(true);
  });

  it('refuses unknown kinds, extra fields and oversized text', () => {
    const parse = (edit: unknown) =>
      ClaudeRespondSchema.safeParse({ ...base, choice: 'approve', edit }).success;
    expect(parse({ kind: 'read', path: 'a.ts' })).toBe(false);
    expect(parse({ kind: 'bash', command: 'ls', timeout: 1 })).toBe(false);
    expect(parse({ kind: 'bash', command: '' })).toBe(false);
    expect(
      parse({ kind: 'write', path: 'a.ts', content: 'x'.repeat(MAX_CLAUDE_EDIT_CHARS + 1) }),
    ).toBe(false);
    expect(
      parse({ kind: 'edit', path: 'a.ts', oldString: '', newString: 'b', replaceAll: false }),
    ).toBe(false);
    expect(parse({ kind: 'multi-edit', path: 'a.ts', edits: [] })).toBe(false);
  });

  it('refuses edited arguments longer than the confirmation shows', () => {
    const parse = (command: string) =>
      ClaudeRespondSchema.safeParse({
        ...base,
        choice: 'approve',
        edit: { kind: 'bash', command },
      }).success;
    expect(parse('x'.repeat(MAX_CLAUDE_EDIT_CONFIRM_CHARS))).toBe(true);
    expect(parse('x'.repeat(MAX_CLAUDE_EDIT_CONFIRM_CHARS + 1))).toBe(false);
    expect(
      claudeEditSummary({
        kind: 'edit',
        path: 'a.ts',
        oldString: 'a',
        newString: 'b',
        replaceAll: true,
      }),
    ).toBe('File: a.ts\n\nReplace every match of:\na\nWith:\nb');
  });

  it('never lets a Codex decision carry edited arguments', () => {
    expect(CodexRespondSchema.safeParse({ ...base, choice: 'approve' }).success).toBe(true);
    expect(
      CodexRespondSchema.safeParse({
        ...base,
        choice: 'approve',
        edit: { kind: 'bash', command: 'echo two' },
      }).success,
    ).toBe(false);
  });
});
