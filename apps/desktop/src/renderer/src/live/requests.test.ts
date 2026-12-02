import type { ClaudePermission } from '@control-center/ipc-contract/claude';
import { describe, expect, it } from 'vitest';
import { requestForFile } from './requests';

const request = (requestId: string, details: string, files?: string[]): ClaudePermission => ({
  requestId,
  tool: 'Write',
  details,
  truncated: false,
  canRemember: true,
  ...(files && { files }),
});

describe('requestForFile (phase 5i.2)', () => {
  it('finds the request about the selected file, not the first one of the agent', () => {
    const requests = [request('a', '{}', ['src/a.ts']), request('b', '{}', ['src/b.ts'])];
    expect(requestForFile(requests, 'src/b.ts')?.requestId).toBe('b');
    expect(requestForFile(requests, 'src/c.ts')).toBeUndefined();
  });

  it('never matches a file only named in the details', () => {
    // a write to src/a.ts whose content mentions src/b.ts is not a request about src/b.ts
    const write = request('a', '{ "content": "import \'./src/b.ts\'" }', ['src/a.ts']);
    expect(requestForFile([write], 'src/b.ts')).toBeUndefined();
    expect(requestForFile([request('c', 'src/b.ts')], 'src/b.ts')).toBeUndefined();
  });

  it('matches a spelling that differs only in case when a single request has it', () => {
    const requests = [request('a', '{}', ['Src/A.ts']), request('b', '{}', ['src/b.ts'])];
    expect(requestForFile(requests, 'src/a.ts')?.requestId).toBe('a');
    // two files of a case-sensitive folder: the exact spelling wins, a tie matches neither
    const twins = [request('a', '{}', ['src/A.ts']), request('b', '{}', ['src/a.ts'])];
    expect(requestForFile(twins, 'src/a.ts')?.requestId).toBe('b');
    expect(requestForFile(twins, 'SRC/a.ts')).toBeUndefined();
  });
});
