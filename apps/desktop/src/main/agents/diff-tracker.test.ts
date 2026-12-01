import type { AgentEvent, AppEventDraft } from '@control-center/event-schema';
import { describe, expect, it } from 'vitest';
import { createDiffTracker } from './diff-tracker';

const written = (path: string): AgentEvent =>
  ({ type: 'file.written', file: { path, external: false } }) as AgentEvent;
const outside = (path: string): AgentEvent =>
  ({ type: 'file.written', file: { path, external: true } }) as AgentEvent;

function setup() {
  const tracker = createDiffTracker('win32');
  const sent = new Map<string, AppEventDraft[]>();
  const open = (key: string, root: string, worktreeKey: string) => {
    sent.set(key, []);
    tracker.open(key, {
      root,
      workspaceId: `ws-${root}`,
      worktreeKey,
      emit: (drafts) => sent.get(key)!.push(...drafts),
    });
  };
  /** One turn of `key` that writes `paths`. */
  const turn = (key: string, id: string | null, paths: string[]) => {
    tracker.turnStarted(key, id ? { kind: 'turn', id } : null);
    tracker.events(key, paths.map(written));
    tracker.turnEnded(key);
  };
  return { tracker, sent, open, turn };
}

describe('diff tracker', () => {
  it('announces the files of a turn and keeps two worktrees apart on the same relative path', () => {
    const { tracker, sent, open, turn } = setup();
    open('claude:a', 'C:\\repo', 'c:\\repo');
    open('codex:b', 'C:\\repo-codex', 'c:\\repo-codex');
    turn('claude:a', 't1', ['src/app.ts']);
    turn('codex:b', 't2', ['src/app.ts']);
    expect(sent.get('claude:a')).toEqual([
      {
        type: 'file.diffAvailable',
        file: { path: 'src/app.ts', external: false },
        attributable: true,
      },
    ]);
    expect(sent.get('codex:b')).toEqual(sent.get('claude:a'));
    expect(tracker.lookup('claude:a', 'src/app.ts')).toEqual({
      ok: true,
      root: 'C:\\repo',
      workspaceId: 'ws-C:\\repo',
      baseline: { kind: 'turn', id: 't1' },
      attributable: true,
    });
    expect(tracker.lookup('codex:b', 'src/app.ts')).toMatchObject({
      root: 'C:\\repo-codex',
      baseline: { id: 't2' },
      attributable: true,
    });
  });

  it('takes away the attribution when another session writes the same file in the same worktree', () => {
    const { tracker, sent, open, turn } = setup();
    open('claude:a', 'C:\\repo', 'c:\\repo');
    // the same worktree, opened from a subfolder: the paths meet as absolute paths
    open('codex:b', 'C:\\repo\\src', 'c:\\repo');
    turn('claude:a', 't1', ['src/App.ts', 'README.md']);
    turn('codex:b', 't2', ['app.ts']);
    expect(tracker.lookup('claude:a', 'src/App.ts')).toMatchObject({
      ok: true,
      attributable: false,
    });
    expect(tracker.lookup('claude:a', 'README.md')).toMatchObject({ ok: true, attributable: true });
    // the later writer's own diff starts after the earlier one: it is still its own
    expect(tracker.lookup('codex:b', 'app.ts')).toMatchObject({ ok: true, attributable: true });
    expect(sent.get('claude:a')!.at(-1)).toEqual({
      type: 'file.diffAvailable',
      file: { path: 'src/App.ts', external: false },
      attributable: false,
    });
    expect(sent.get('claude:a')).toHaveLength(3);
    // the same session writing again opens a new window from its new baseline
    turn('claude:a', 't3', ['src/App.ts']);
    expect(tracker.lookup('claude:a', 'src/App.ts')).toMatchObject({
      baseline: { id: 't3' },
      attributable: true,
    });
  });

  it('keeps a mixed diff mixed, whatever is written after', () => {
    const { tracker, open, turn } = setup();
    open('claude:a', 'C:\\repo', 'c:\\repo');
    open('codex:b', 'C:\\repo', 'c:\\repo');
    turn('claude:a', 't1', ['src/a.ts']);
    turn('codex:b', 't2', ['src/a.ts']);
    // many writes of both sessions afterwards, the same file included
    for (let i = 0; i < 40; i++) {
      turn('codex:b', `b${i}`, ['src/a.ts', ...Array.from({ length: 200 }, (_, n) => `f${n}.ts`)]);
      turn('claude:a', `a${i}`, ['other.ts']);
    }
    expect(tracker.lookup('claude:a', 'src/a.ts')).toMatchObject({
      baseline: { id: 't1' },
      attributable: false,
    });
  });

  it('has no diff for a file the session did not write, wrote outside, or wrote without a baseline', () => {
    const { tracker, open, turn } = setup();
    open('claude:a', 'C:\\repo', 'c:\\repo');
    turn('claude:a', null, ['a.ts']);
    tracker.turnStarted('claude:a', { kind: 'turn', id: 't2' });
    tracker.events('claude:a', [outside('~/notes.txt')]);
    tracker.turnEnded('claude:a');
    expect(tracker.lookup('claude:a', 'a.ts')).toEqual({ ok: false, error: 'no-diff' });
    expect(tracker.lookup('claude:a', 'b.ts')).toEqual({ ok: false, error: 'no-diff' });
    expect(tracker.lookup('claude:a', '~/notes.txt')).toEqual({ ok: false, error: 'no-diff' });
    expect(tracker.lookup('codex:x', 'a.ts')).toBeUndefined();
    tracker.close('claude:a');
    expect(tracker.lookup('claude:a', 'a.ts')).toBeUndefined();
  });

  it('ignores writes reported outside a turn', () => {
    const { tracker, sent, open } = setup();
    open('claude:a', 'C:\\repo', 'c:\\repo');
    tracker.events('claude:a', [written('a.ts')]);
    tracker.turnEnded('claude:a');
    expect(sent.get('claude:a')).toEqual([]);
  });
});
