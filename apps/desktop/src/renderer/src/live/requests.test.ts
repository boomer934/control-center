import type { ClaudePermission } from '@control-center/ipc-contract/claude';
import { describe, expect, it } from 'vitest';
import { requestForFile } from './requests';

const base = { tool: 'Write', truncated: false, canRemember: true };
const write = (requestId: string, path: string): ClaudePermission => ({
  ...base,
  requestId,
  details: '{}',
  editable: { kind: 'write', path, content: '' },
});
const readOnly = (requestId: string, details: string): ClaudePermission => ({
  ...base,
  requestId,
  details,
  locked: 'provider',
});

describe('requestForFile (phase 5i.2)', () => {
  it('finds the request about the selected file, not the first one of the agent', () => {
    const requests = [write('a', 'src/a.ts'), write('b', 'src/b.ts')];
    expect(requestForFile(requests, 'src/b.ts')?.requestId).toBe('b');
    expect(requestForFile(requests, 'src/c.ts')).toBeUndefined();
  });

  it('matches a read-only request by a whole path in its details', () => {
    const codex = readOnly('c', '{\n  "path": ".\\\\src\\\\index.ts"\n}');
    expect(requestForFile([codex], 'src/index.ts')?.requestId).toBe('c');
    expect(requestForFile([codex], 'index.ts')).toBeUndefined();
    expect(requestForFile([readOnly('d', '"src/index.tsx"')], 'src/index.ts')).toBeUndefined();
  });
});
