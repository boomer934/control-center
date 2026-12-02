// Phase 5g.1 (ADR 0021): sessions of both providers on two worktrees of one repository.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeUpdate } from '@control-center/ipc-contract/claude';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createAgentService, type AgentProvider, type AgentSession } from './service';
import { worktreeKey, type Worktree } from './worktree';

const CLAUDE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CODEX_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const REQUEST = '16fd2706-8baf-433b-82eb-8c7fada847da';
const WS_MAIN = 'a'.repeat(64);
const WS_LINKED = 'b'.repeat(64);
const MAIN = 'C:\\repo\\app';
const LINKED = 'C:\\repo\\app-codex';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const WORKTREES: Record<string, Worktree> = {
  [MAIN]: { key: worktreeKey(MAIN), name: 'app', branch: 'main' },
  [LINKED]: { key: worktreeKey(LINKED), name: 'app-codex', branch: 'feat/other' },
  // a second workspace opened on a folder of the main worktree
  [`${MAIN}\\src`]: { key: worktreeKey(MAIN), name: 'app', branch: 'main' },
};

interface FakeSession extends AgentSession {
  status: 'idle' | 'running' | 'closed';
  send: Mock<AgentSession['send']>;
  respond: Mock<AgentSession['respond']>;
  interrupt: Mock<AgentSession['interrupt']>;
}

function service(
  provider: AgentProvider,
  roots: Map<string, boolean>,
  verifyRoot = async (root: string) => roots.get(root) ?? true,
  worktree = async (root: string) => WORKTREES[root]!,
) {
  const dataDir = mkdtempSync(join(tmpdir(), `cc-agents-${provider}-`));
  dirs.push(dataDir);
  const sessions: FakeSession[] = [];
  const updates: ClaudeUpdate[] = [];
  const agents = createAgentService<string>({
    provider,
    dataDir,
    report: () => {},
    maxSessions: 4,
    program: async () => provider,
    catalog: async () => ({
      models: [],
      defaults: { model: null, effort: null },
      current: { model: null, effort: null },
    }),
    prepareTurn: async () => null,
    worktree,
    verifyRoot,
    open: async () => {
      const session: FakeSession = {
        status: 'idle',
        hooks: false,
        send: vi.fn<AgentSession['send']>(() => {
          session.status = 'running';
          return 'started';
        }),
        respond: vi.fn<AgentSession['respond']>((requestId) =>
          requestId === REQUEST ? 'resolved' : 'stale',
        ),
        interrupt: vi.fn<AgentSession['interrupt']>(() => {
          session.status = 'idle';
          return true;
        }),
        reportErrors: () => {},
        terminate: () => {},
        close: async () => {},
      };
      sessions.push(session);
      return session;
    },
  });
  return { agents, sessions, updates, publish: (u: ClaudeUpdate) => updates.push(u) };
}

/** Both providers with the cross-provider check the IPC layer wires (`ipc.ts`). */
async function pair(claudeRoot = MAIN, codexRoot = LINKED) {
  const roots = new Map<string, boolean>();
  const claude = service('claude', roots);
  const codex = service('codex', roots);
  const workspace = (root: string) => (root === LINKED ? WS_LINKED : WS_MAIN);
  expect(
    await claude.agents.start(
      1,
      { id: CLAUDE_ID, workspaceId: workspace(claudeRoot) },
      claudeRoot,
      claude.publish,
    ),
  ).toBe('started');
  expect(
    await codex.agents.start(
      1,
      { id: CODEX_ID, workspaceId: workspace(codexRoot) },
      codexRoot,
      codex.publish,
    ),
  ).toBe('started');
  return {
    roots,
    claude,
    codex,
    sendClaude: (text: string) =>
      claude.agents.send(1, CLAUDE_ID, text, codex.agents.isWorktreeBusy),
    sendCodex: (text: string) => codex.agents.send(1, CODEX_ID, text, claude.agents.isWorktreeBusy),
  };
}

describe('simultaneous sessions (5g.1)', () => {
  it('runs one turn per worktree at the same time', async () => {
    const { claude, codex, sendClaude, sendCodex } = await pair();
    expect(await sendClaude('edit src/index.ts')).toBe('started');
    expect(await sendCodex('edit src/index.ts')).toBe('started');
    expect(claude.agents.isWorktreeBusy(worktreeKey(MAIN))).toBe(true);
    expect(codex.agents.isWorktreeBusy(worktreeKey(LINKED))).toBe(true);
    expect(claude.agents.isWorktreeBusy(worktreeKey(LINKED))).toBe(false);
    await Promise.all([claude.agents.closeAll(), codex.agents.closeAll()]);
  });

  it('queues turns on the same worktree, even from two workspaces of it', async () => {
    const { claude, codex, sendClaude, sendCodex } = await pair(MAIN, `${MAIN}\\src`);
    expect(await sendClaude('first')).toBe('started');
    expect(await sendCodex('second')).toBe('busy');
    expect(codex.sessions[0]!.send).not.toHaveBeenCalled();
    claude.sessions[0]!.status = 'idle';
    expect(await sendCodex('second')).toBe('started');
    expect(await sendClaude('third')).toBe('busy');
    await Promise.all([claude.agents.closeAll(), codex.agents.closeAll()]);
  });

  it('answers and interrupts only the session named, while the other keeps working', async () => {
    const { claude, codex, sendClaude, sendCodex } = await pair();
    await sendClaude('one');
    await sendCodex('two');
    const decision = { id: CODEX_ID, requestId: REQUEST, choice: 'approve' as const };
    expect(await codex.agents.respond(1, decision)).toBe('resolved');
    // the other provider's service does not know this session id
    expect(await claude.agents.respond(1, decision)).toBe('stale');
    expect(claude.sessions[0]!.respond).not.toHaveBeenCalled();
    expect(codex.agents.interrupt(1, CODEX_ID)).toBe(true);
    expect(claude.sessions[0]!.interrupt).not.toHaveBeenCalled();
    expect(claude.sessions[0]!.status).toBe('running');
    expect(codex.sessions[0]!.status).toBe('idle');
    await Promise.all([claude.agents.closeAll(), codex.agents.closeAll()]);
  });

  it('works on a session whose workspace is not the active one, while its root is unchanged', async () => {
    const { roots, claude, sendClaude, sendCodex } = await pair();
    // no "active workspace" check: the session's own root is what is verified
    expect(await sendCodex('in the background')).toBe('started');
    roots.set(MAIN, false);
    expect(await sendClaude('after a junction swap')).toBe('workspace-unavailable');
    expect(
      await claude.agents.respond(1, { id: CLAUDE_ID, requestId: REQUEST, choice: 'approve' }),
    ).toBe('failed');
    expect(claude.sessions[0]!.send).not.toHaveBeenCalled();
    expect(claude.sessions[0]!.respond).not.toHaveBeenCalled();
  });

  it('does not start a turn on a session closed while its root was being checked', async () => {
    let release!: (ok: boolean) => void;
    const claude = service(
      'claude',
      new Map(),
      () => new Promise((resolve) => (release = resolve)),
    );
    await claude.agents.start(1, { id: CLAUDE_ID, workspaceId: WS_MAIN }, MAIN, claude.publish);
    const sending = claude.agents.send(1, CLAUDE_ID, 'late');
    await claude.agents.close(1, CLAUDE_ID);
    release(true);
    expect(await sending).toBe('closed');
    expect(claude.sessions[0]!.send).not.toHaveBeenCalled();
  });

  it('waits for a Git panel write on the repository root when the session is in a subfolder', async () => {
    const claude = service('claude', new Map());
    const SUB = `${MAIN}\\src`;
    await claude.agents.start(1, { id: CLAUDE_ID, workspaceId: WS_MAIN }, SUB, claude.publish);
    // the panel locks the key of the worktree root, as `createGitService` does
    const panel = new Set([worktreeKey(MAIN)]);
    const send = () => claude.agents.send(1, CLAUDE_ID, 'edit', (key) => panel.has(key));
    expect(await send()).toBe('busy');
    expect(claude.sessions[0]!.send).not.toHaveBeenCalled();
    panel.clear();
    expect(await send()).toBe('started');
    await claude.agents.closeAll();
  });

  it('asks to reopen a session whose worktree changed since it opened', async () => {
    const SUB = `${MAIN}\\src`;
    // opened before Git existed in the parent folder: the subfolder was its own worktree
    let current: Worktree = { key: worktreeKey(SUB), name: 'src', branch: null };
    const claude = service('claude', new Map(), undefined, async () => current);
    await claude.agents.start(1, { id: CLAUDE_ID, workspaceId: WS_MAIN }, SUB, claude.publish);
    current = WORKTREES[SUB]!;
    expect(await claude.agents.send(1, CLAUDE_ID, 'edit')).toBe('workspace-unavailable');
    expect(claude.sessions[0]!.send).not.toHaveBeenCalled();
    await claude.agents.closeAll();
  });

  it('tells the chat and the history which worktree and branch each session uses', async () => {
    const { claude, codex, sendClaude } = await pair();
    expect(claude.updates).toContainEqual({
      kind: 'worktree',
      id: CLAUDE_ID,
      name: 'app',
      branch: 'main',
    });
    expect(codex.updates).toContainEqual({
      kind: 'worktree',
      id: CODEX_ID,
      name: 'app-codex',
      branch: 'feat/other',
    });
    await sendClaude('first');
    claude.sessions[0]!.status = 'idle';
    await sendClaude('second');
    await claude.agents.closeAll();
    const [saved] = await claude.agents.listHistory(WS_MAIN);
    expect((await claude.agents.readHistory(WS_MAIN, saved!.id))?.records).toEqual([
      { kind: 'prompt', text: 'first' },
      { kind: 'worktree', name: 'app', branch: 'main' },
      { kind: 'prompt', text: 'second' },
    ]);
  });
});
