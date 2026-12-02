// Phase 5i.3 (ADR 0027): the end of every turn, its fork point and the provider's point, and the
// opening of a branch's session.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitCheckpoint } from '@control-center/ipc-contract';
import type { ClaudeUpdate } from '@control-center/ipc-contract/claude';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClaudeHistory } from '../claude/history';
import {
  createAgentService,
  type AgentOpenOptions,
  type AgentServiceDeps,
  type AgentSession,
} from './service';
import { worktreeKey } from './worktree';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const WS = 'a'.repeat(64);
const ROOT = 'C:\\repo\\app';
const POINT = '86ef821f-cd0f-4d45-8d4e-741443bee15c';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function harness(deps: Partial<AgentServiceDeps<string>> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cc-turn-end-'));
  dirs.push(dataDir);
  const opened: AgentOpenOptions[] = [];
  const sessions: { status: 'idle' | 'running' | 'closed' }[] = [];
  const updates: ClaudeUpdate[] = [];
  const checkpoint: GitCheckpoint = {
    id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    at: '2026-12-03T10:00:00.000Z',
  };
  const endTurn = vi.fn<NonNullable<AgentServiceDeps<string>['endTurn']>>(async () => checkpoint);
  const agents = createAgentService<string>({
    provider: 'claude',
    dataDir,
    report: () => {},
    maxSessions: 4,
    program: async () => 'claude',
    catalog: async () => ({
      models: [],
      defaults: { model: null, effort: null },
      current: { model: null, effort: null },
    }),
    worktree: async () => ({ key: worktreeKey(ROOT), name: 'app', branch: 'main' }),
    verifyRoot: async () => true,
    endTurn,
    open: async (options) => {
      opened.push(options);
      const session: AgentSession & { status: 'idle' | 'running' | 'closed' } = {
        status: 'idle',
        hooks: false,
        send: vi.fn(() => {
          session.status = 'running';
          options.onStatus('running');
          return 'started' as const;
        }),
        respond: () => 'stale',
        interrupt: () => false,
        reportErrors: () => {},
        terminate: () => {},
        close: async () => {},
      };
      sessions.push(session);
      return session;
    },
    ...deps,
  });
  /** Ends the running turn as a session does: its point, then `idle`. */
  const finish = (point?: string) => {
    const options = opened.at(-1)!;
    if (point) options.onTurnPoint?.(point);
    sessions.at(-1)!.status = 'idle';
    options.onStatus('idle');
  };
  return {
    agents,
    opened,
    updates,
    endTurn,
    checkpoint,
    finish,
    history: createClaudeHistory(dataDir),
    publish: (update: ClaudeUpdate) => updates.push(update),
  };
}

describe('the end of a turn (phase 5i.3)', () => {
  it('saves a turn end with its fork point and keeps the provider point in the main', async () => {
    const h = harness();
    expect(await h.agents.start(1, { id: ID, workspaceId: WS }, ROOT, h.publish)).toBe('started');
    expect(await h.agents.send(1, ID, 'first')).toBe('started');
    h.finish(POINT);
    await h.agents.close(1, ID);
    expect(h.endTurn).toHaveBeenCalledWith(ROOT, WS, expect.any(Function), worktreeKey(ROOT));
    const live = h.updates.find((update) => update.kind === 'turn-end');
    expect(live).toMatchObject({ kind: 'turn-end', id: ID, checkpoint: h.checkpoint });
    const [summary] = await h.history.list(WS);
    const saved = await h.history.read(WS, summary!.id);
    const end = saved!.records.find((record) => record.kind === 'turn-end');
    expect(end).toEqual({ kind: 'turn-end', turnId: expect.any(String), checkpoint: h.checkpoint });
    expect(saved!.points.get(end!.kind === 'turn-end' ? end!.turnId : '')).toBe(POINT);
    // the renderer's history never carries the provider's point
    const forRenderer = await h.agents.readHistory(WS, summary!.id);
    expect(JSON.stringify(forRenderer)).not.toContain(POINT);
  });

  it('waits for the end of the last turn before the next one starts', async () => {
    let release!: (value: GitCheckpoint | null) => void;
    const h = harness({
      endTurn: () => new Promise((resolve) => (release = resolve)),
    });
    await h.agents.start(1, { id: ID, workspaceId: WS }, ROOT, h.publish);
    await h.agents.send(1, ID, 'first');
    h.finish(POINT);
    const next = h.agents.send(1, ID, 'second');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.updates.filter((update) => update.kind === 'prompt')).toHaveLength(1);
    release(null);
    expect(await next).toBe('started');
    const kinds = h.updates.map((update) => update.kind).filter((kind) => kind !== 'status');
    expect(kinds.indexOf('turn-end')).toBeLessThan(kinds.lastIndexOf('prompt'));
    await h.agents.closeAll();
  });

  it('opens a branch by forking the source session at its point, then resumes its own id', async () => {
    const h = harness();
    const branch = '9b2f1c3e-1111-4222-8333-944455556666';
    await h.history.create(WS, branch, 'Source title', [
      {
        kind: 'origin',
        provider: 'claude',
        workspaceId: 'b'.repeat(64),
        historyId: ID,
        turnId: '16fd2706-8baf-433b-82eb-8c7fada847da',
        title: 'Source title',
        worktree: { name: 'app', branch: 'main' },
        context: 'native',
      },
      { kind: 'fork', resume: 'source-session', at: POINT },
      { kind: 'prompt', text: 'earlier' },
    ]);
    expect(
      await h.agents.start(1, { id: ID, workspaceId: WS, historyId: branch }, ROOT, h.publish),
    ).toBe('started');
    expect(h.opened[0]).toMatchObject({ resume: 'source-session', fork: { at: POINT } });
    // the branch's own session id, once known, wins over the fork
    h.opened[0]!.onSessionId('branch-session');
    await h.agents.send(1, ID, 'go on');
    h.finish();
    await h.agents.close(1, ID);
    await h.agents.start(1, { id: ID, workspaceId: WS, historyId: branch }, ROOT, h.publish);
    expect(h.opened[1]!.resume).toBe('branch-session');
    expect(h.opened[1]!.fork).toBeUndefined();
    await h.agents.closeAll();
  });

  it('opens an exported branch as a new session with its history', async () => {
    const h = harness();
    const branch = '9b2f1c3e-1111-4222-8333-944455556667';
    await h.history.create(WS, branch, 'Source title', [
      {
        kind: 'origin',
        provider: 'codex',
        workspaceId: 'b'.repeat(64),
        historyId: ID,
        turnId: '16fd2706-8baf-433b-82eb-8c7fada847da',
        title: 'Source title',
        worktree: { name: 'app', branch: null },
        context: 'export',
      },
    ]);
    expect(
      await h.agents.start(1, { id: ID, workspaceId: WS, historyId: branch }, ROOT, h.publish),
    ).toBe('started');
    expect(h.opened[0]!.resume).toBeUndefined();
    expect(h.opened[0]!.fork).toBeUndefined();
    const [summary] = await h.history.list(WS);
    expect(summary!.origin).toMatchObject({ provider: 'codex', historyId: ID, context: 'export' });
    await h.agents.closeAll();
  });
});
