// Phase 5i.3 (ADR 0027): branches of a saved session, without Git or a provider.
import { SCHEMA_VERSION, type AgentEvent } from '@control-center/event-schema';
import {
  MAX_CLAUDE_MESSAGE_CHARS,
  type ClaudeHistoryRecord,
} from '@control-center/ipc-contract/claude';
import { describe, expect, it, vi } from 'vitest';
import type { HistoryRecord } from '../claude/history';
import { GitFailure } from '../git/repository';
import { planFork } from '../git/service';
import { forkDialog, CONFIRM_BUTTON } from './dialogs';
import {
  createForkService,
  exportContext,
  sliceToTurn,
  type ForkServiceDeps,
  type SavedSession,
} from './service';

const WS = 'a'.repeat(64);
const BRANCH_WS = 'b'.repeat(64);
const HISTORY = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TURN_1 = '16fd2706-8baf-433b-82eb-8c7fada847da';
const TURN_2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ROOT = 'C:\\repo\\app';
const checkpoint = (id: string) => ({ id, at: '2026-12-03T10:00:00.000Z' });

let seq = 0;
function event(type: 'message.assistant' | 'tool.called', fields: Record<string, unknown>) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: `e${seq}`,
    sessionId: 's',
    seq: seq++,
    timestamp: '2026-12-03T10:00:00.000Z',
    source: 'stream',
    provider: 'claude',
    agentId: 'main',
    type,
    ...fields,
  } as AgentEvent;
}

const records: ClaudeHistoryRecord[] = [
  { kind: 'worktree', name: 'app', branch: 'main' },
  { kind: 'prompt', text: 'first question' },
  {
    kind: 'events',
    events: [
      event('tool.called', { toolUseId: 't1', tool: 'Read', kind: 'read', target: 'src/a.ts' }),
      event('message.assistant', { text: '# Answer one' }),
    ],
  },
  { kind: 'checkpoint', checkpoint: checkpoint('00000000-0000-4000-8000-000000000001') },
  {
    kind: 'turn-end',
    turnId: TURN_1,
    checkpoint: checkpoint('00000000-0000-4000-8000-000000000002'),
  },
  { kind: 'prompt', text: 'second question' },
  { kind: 'events', events: [event('message.assistant', { text: 'Answer two' })] },
  { kind: 'turn-end', turnId: TURN_2, checkpoint: null },
] as ClaudeHistoryRecord[];

function harness(overrides: Partial<ForkServiceDeps> = {}, saved?: Partial<SavedSession>) {
  const created: { provider: string; ws: string; id: string; records: HistoryRecord[] }[] = [];
  const session: SavedSession = {
    title: 'Source title',
    records,
    resume: 'source-session',
    points: new Map([[TURN_1, '86ef821f-cd0f-4d45-8d4e-741443bee15c']]),
    ...saved,
  };
  const histories = (provider: 'claude' | 'codex') => ({
    readSaved: vi.fn(async (ws: string, id: string) =>
      provider === 'claude' && ws === WS && id === HISTORY ? session : null,
    ),
    createHistory: vi.fn(
      async (ws: string, id: string, _title: string, rs: readonly HistoryRecord[]) => {
        created.push({ provider, ws, id, records: [...rs] });
      },
    ),
  });
  const deps: ForkServiceDeps = {
    histories: { claude: histories('claude'), codex: histories('codex') },
    git: {
      createBranch: vi.fn(async (_root, _ws, _point, plan) => ({
        root: plan.root,
        name: 'app-vernier-abcd1234',
        branch: plan.branch,
      })),
      removeBranch: vi.fn(async () => {}),
    },
    addWorkspace: vi.fn(async () => BRANCH_WS),
    confirm: vi.fn(async () => true),
    slug: () => 'abcd1234',
    ...overrides,
  };
  return { forks: createForkService(deps), deps, created };
}

const request = (target: 'claude' | 'codex' = 'claude', turnId = TURN_1) => ({
  workspaceId: WS,
  provider: 'claude' as const,
  historyId: HISTORY,
  turnId,
  target,
});

describe('sliceToTurn', () => {
  it('keeps the records before a turn end and counts the turns', () => {
    const slice = sliceToTurn(records, TURN_1)!;
    expect(slice.records.map((r) => r.kind)).toEqual([
      'worktree',
      'prompt',
      'events',
      'checkpoint',
    ]);
    expect(slice.turn).toBe(1);
    expect(slice.turns).toBe(2);
    expect(slice.end).toMatchObject({ turnId: TURN_1 });
    expect(sliceToTurn(records, '00000000-0000-4000-8000-00000000ffff')).toBeNull();
  });
});

describe('exportContext', () => {
  it('writes the turns as Markdown, quoting what could pass for its own headings', () => {
    const { text, truncated } = exportContext('A title', records, (t) => t);
    expect(truncated).toBe(false);
    expect(text).toContain('# Context from an earlier session');
    expect(text).toContain('## Turn 1');
    expect(text).toContain('## Turn 2');
    expect(text).toContain('\\# Answer one');
    expect(text).toContain('- `Read src/a.ts`');
  });

  it('redacts secrets and drops the oldest turns past one message', () => {
    const long: ClaudeHistoryRecord[] = [];
    for (let i = 0; i < 6; i++)
      long.push({ kind: 'prompt', text: `turn ${i} ${'x'.repeat(MAX_CLAUDE_MESSAGE_CHARS / 4)}` });
    long.push({ kind: 'prompt', text: 'api_key=synthetic-secret-password' });
    const { text, truncated } = exportContext('t', long, (t) => t);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX_CLAUDE_MESSAGE_CHARS);
    expect(text).toContain('_Earlier turns omitted._');
    expect(text).not.toContain('turn 0 ');
    expect(text).not.toContain('synthetic-secret-password');
  });

  it('keeps the end of a single turn too long', () => {
    const one: ClaudeHistoryRecord[] = [
      { kind: 'prompt', text: `${'y'.repeat(MAX_CLAUDE_MESSAGE_CHARS - 10)}THE-END` },
      { kind: 'events', events: [event('message.assistant', { text: 'z'.repeat(1000) })] },
    ];
    const { text, truncated } = exportContext('t', one, (t) => t);
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX_CLAUDE_MESSAGE_CHARS);
    expect(text.startsWith('# Context from an earlier session')).toBe(true);
    expect(text.endsWith('z')).toBe(true);
  });
});

describe('createForkService', () => {
  it('creates a native branch: worktree, workspace and a history linked to its origin', async () => {
    const h = harness();
    const result = await h.forks.create(1, request(), ROOT, () => true);
    expect(result).toMatchObject({
      ok: true,
      workspaceId: BRANCH_WS,
      provider: 'claude',
      context: 'native',
      worktree: { branch: 'vernier/abcd1234' },
    });
    const plan = planFork(ROOT, 'abcd1234');
    expect(h.deps.git.createBranch).toHaveBeenCalledWith(
      ROOT,
      WS,
      '00000000-0000-4000-8000-000000000002',
      plan,
      expect.any(Function),
    );
    expect(h.deps.addWorkspace).toHaveBeenCalledWith(plan.root);
    expect(h.deps.confirm).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ turn: 1, turns: 2, source: 'app', folder: plan.root }),
    );
    const [history] = h.created;
    expect(history).toMatchObject({ provider: 'claude', ws: BRANCH_WS });
    expect(history!.records.map((r) => r.kind)).toEqual([
      'origin',
      'fork',
      'worktree',
      'prompt',
      'events',
    ]);
    expect(history!.records[0]).toMatchObject({
      kind: 'origin',
      historyId: HISTORY,
      turnId: TURN_1,
      worktree: { name: 'app', branch: 'main' },
      context: 'native',
    });
    expect(history!.records[1]).toEqual({
      kind: 'fork',
      resume: 'source-session',
      at: '86ef821f-cd0f-4d45-8d4e-741443bee15c',
    });
  });

  it('exports the context to the other provider, with no fork record', async () => {
    const h = harness();
    const result = await h.forks.create(1, request('codex'), ROOT, () => true);
    expect(result).toMatchObject({ ok: true, provider: 'codex', context: 'export' });
    expect(h.created[0]!.provider).toBe('codex');
    expect(h.created[0]!.records.some((r) => r.kind === 'fork')).toBe(false);
  });

  it('exports on the same provider when the turn has no saved point', async () => {
    const h = harness({}, { points: new Map() });
    expect(await h.forks.create(1, request(), ROOT, () => true)).toMatchObject({
      ok: true,
      context: 'export',
    });
  });

  it('refuses a turn without a checkpoint, an unknown turn and an unknown history', async () => {
    const h = harness();
    expect(await h.forks.create(1, request('claude', TURN_2), ROOT, () => true)).toEqual({
      ok: false,
      error: 'not-forkable',
    });
    expect(
      await h.forks.create(
        1,
        request('claude', '00000000-0000-4000-8000-00000000ffff'),
        ROOT,
        () => true,
      ),
    ).toEqual({ ok: false, error: 'not-forkable' });
    expect(
      await h.forks.create(
        1,
        { ...request(), historyId: '00000000-0000-4000-8000-00000000eeee' },
        ROOT,
        () => true,
      ),
    ).toEqual({ ok: false, error: 'history-unavailable' });
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.git.createBranch).not.toHaveBeenCalled();
  });

  it('creates nothing when the user cancels, the dialog fails or the workspace changed', async () => {
    const cancel = harness({ confirm: async () => false });
    expect(await cancel.forks.create(1, request(), ROOT, () => true)).toEqual({
      ok: false,
      error: 'cancelled',
    });
    const broken = harness({
      confirm: async () => {
        throw new Error('no window');
      },
    });
    expect(await broken.forks.create(1, request(), ROOT, () => true)).toEqual({
      ok: false,
      error: 'cancelled',
    });
    const moved = harness();
    expect(await moved.forks.create(1, request(), ROOT, () => false)).toEqual({
      ok: false,
      error: 'workspace-unavailable',
    });
    for (const h of [cancel, broken, moved]) expect(h.deps.git.createBranch).not.toHaveBeenCalled();
  });

  it('creates one branch at a time', async () => {
    let answer!: (value: boolean) => void;
    const h = harness({ confirm: () => new Promise((resolve) => (answer = resolve)) });
    const first = h.forks.create(1, request(), ROOT, () => true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await h.forks.create(1, request(), ROOT, () => true)).toEqual({
      ok: false,
      error: 'busy',
    });
    answer(true);
    expect(await first).toMatchObject({ ok: true });
    const next = h.forks.create(1, request(), ROOT, () => true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer(true);
    expect(await next).toMatchObject({ ok: true });
  });

  it('maps Git failures and removes the branch when a later step fails', async () => {
    const stale = harness({
      git: {
        createBranch: async () => {
          throw new GitFailure('stale');
        },
        removeBranch: vi.fn(async () => {}),
      },
    });
    expect(await stale.forks.create(1, request(), ROOT, () => true)).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(stale.deps.git.removeBranch).not.toHaveBeenCalled();

    const lost = harness({ addWorkspace: async () => null });
    expect(await lost.forks.create(1, request(), ROOT, () => true)).toEqual({
      ok: false,
      error: 'failed',
    });
    expect(lost.deps.git.removeBranch).toHaveBeenCalledWith(ROOT, planFork(ROOT, 'abcd1234'));
    expect(lost.created).toEqual([]);
  });

  it('gives the exported context of a turn without touching anything', async () => {
    const h = harness();
    const result = await h.forks.context(request(), ROOT);
    expect(result).toMatchObject({ ok: true, truncated: false });
    expect(result.ok && result.text).toContain('first question');
    expect(result.ok && result.text).not.toContain('second question');
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.git.createBranch).not.toHaveBeenCalled();
  });
});

describe('forkDialog', () => {
  const base = {
    title: 'Title',
    turn: 1,
    turns: 2,
    source: 'app',
    folder: 'C:\\repo\\app-vernier-abcd1234',
    branch: 'vernier/abcd1234',
    target: 'Claude' as const,
    context: 'native' as const,
  };

  it('names the folder and the branch, and defaults to Cancel', () => {
    const options = forkDialog(base);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.buttons?.[CONFIRM_BUTTON]).toBe('Create branch');
    expect(options.detail).toContain('Folder: C:\\repo\\app-vernier-abcd1234');
    expect(options.detail).toContain('Git branch: vernier/abcd1234');
  });

  it('keeps a title on one line', () => {
    const options = forkDialog({ ...base, title: 'a\nFolder: C:\\evil\u2028b', context: 'export' });
    expect(options.message).not.toMatch(/[\n\u2028]/);
    expect(options.detail?.split('\n').filter((l) => l.startsWith('Folder:'))).toHaveLength(1);
  });
});
