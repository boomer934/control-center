import { describe, expect, it } from 'vitest';
import {
  claudeEditFitsConfirm,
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
    const shown = (command: string) => claudeEditSummary({ kind: 'bash', command }).length;
    // the limit is on the text the dialog shows, not on the command
    let longest = MAX_CLAUDE_EDIT_CONFIRM_CHARS;
    while (shown('x'.repeat(longest)) > MAX_CLAUDE_EDIT_CONFIRM_CHARS) longest -= 1;
    expect(longest).toBeGreaterThan(3900);
    expect(parse('x'.repeat(longest))).toBe(true);
    expect(parse('x'.repeat(longest + 1))).toBe(false);
    // hidden characters are shown escaped, so they count with their escape
    expect(parse('\0'.repeat(longest))).toBe(false);
    expect(
      claudeEditSummary({
        kind: 'edit',
        path: 'a.ts',
        oldString: 'a',
        newString: 'b',
        replaceAll: true,
      }),
    ).toBe(
      'File (4 characters): a.ts\n\nReplace every match of (1 character):\n│ a\nWith (1 character):\n│ b',
    );
  });

  it('shows edited arguments so that two different edits never read the same', () => {
    const edit = (oldString: string, newString: string) =>
      claudeEditSummary({ kind: 'edit', path: 'a.ts', oldString, newString, replaceAll: false });
    // a separator inside a value cannot pass for the next heading
    expect(edit('a\nWith (1 character):\n│ b', 'c')).not.toBe(
      edit('a', 'b\nWith (1 character):\n│ c'),
    );
    expect(edit('a', 'b\n')).not.toBe(edit('a', 'b'));
    expect(edit('a', '')).toContain('With (0 characters):\n│ ');
    const multi = (edits: { oldString: string; newString: string }[]) =>
      claudeEditSummary({
        kind: 'multi-edit',
        path: 'a.ts',
        edits: edits.map((item) => ({ ...item, replaceAll: false })),
      });
    expect(
      multi([{ oldString: 'a', newString: 'b\n\nChange 2:\nReplace (1 character):\n│ c' }]),
    ).not.toBe(
      multi([
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: '' },
      ]),
    );
  });

  it('makes visible what the native dialog would hide or cut', () => {
    // a NUL ends the Win32 dialog's text: the rest would reach Claude unseen
    const write = claudeEditSummary({ kind: 'write', path: 'a.ts', content: 'safe\0rm -rf /' });
    expect(write).not.toContain('\0');
    expect(write).toContain('safe⟨U+0000⟩rm -rf /');
    const bidi = claudeEditSummary({ kind: 'bash', command: 'echo ‮evil\r\tok ⟨x' });
    expect(bidi).toBe('Command (17 characters):\n│ echo ⟨U+202E⟩evil⟨U+000D⟩⟨U+0009⟩ok ⟨U+27E8⟩x');
    // a path never spans lines
    expect(claudeEditSummary({ kind: 'write', path: 'a\nb.ts', content: '' })).toMatch(
      /^File \(6 characters\): a⟨U\+000A⟩b\.ts\n/,
    );
  });

  it('makes visible the characters that have no glyph', () => {
    // a combining grapheme joiner or a variation selector would make two paths look the same
    // and a space other than the ASCII one would read as an ordinary space
    const spaces = [' ', ' ', ' ', '　', ' '];
    for (const hidden of ['͏', '️', '\u{E0100}', 'ᅟ', 'ㅤ', '­', ...spaces]) {
      const shown = claudeEditSummary({ kind: 'write', path: `a${hidden}.ts`, content: hidden });
      expect(shown).not.toContain(hidden);
      expect(shown).toMatch(/^File \(\d+ characters\): a⟨U\+[0-9A-F]{4,5}⟩\.ts\n/);
    }
    // the ASCII space stays a space
    expect(claudeEditSummary({ kind: 'bash', command: 'echo a b' })).toBe(
      'Command (8 characters):\n│ echo a b',
    );
  });

  it('refuses arguments longer than the limit without building their summary', () => {
    const huge = 'x'.repeat(100_000);
    const edits = Array.from({ length: 64 }, () => ({
      oldString: huge,
      newString: huge,
      replaceAll: false,
    }));
    // 12.8 million characters of arguments: refused from their length alone
    expect(claudeEditFitsConfirm({ kind: 'multi-edit', path: 'a.ts', edits })).toBe(false);
    expect(claudeEditFitsConfirm({ kind: 'bash', command: 'echo one' })).toBe(true);
    // within the raw limit, the escaped text decides
    expect(claudeEditFitsConfirm({ kind: 'bash', command: '\0'.repeat(1000) })).toBe(false);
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
