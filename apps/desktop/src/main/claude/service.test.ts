import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION, type AgentEvent, type ErrorDraft } from '@control-center/event-schema';
import type { ClaudeUpdate } from '@control-center/ipc-contract/claude';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitFailure } from '../git/repository';
import { createClaudeService, lastChosenConfig } from './service';
import type { ClaudeSessionOptions, openClaudeSession } from './session';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const WS = 'a'.repeat(64);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(
  programs = {
    claude: { command: 'claude.exe', args: [] } as { command: string; args: string[] } | undefined,
  },
  openGate?: Promise<void>,
  prepareTurn?: Parameters<typeof createClaudeService>[0]['prepareTurn'],
  extra: Partial<Parameters<typeof createClaudeService>[0]> = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cc-svc-'));
  dirs.push(dataDir);
  const root = { ok: true };
  const opened: Array<
    ClaudeSessionOptions & {
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      respond: ReturnType<typeof vi.fn>;
      reportErrors: ReturnType<typeof vi.fn>;
    }
  > = [];
  const open = (async (options: ClaudeSessionOptions) => {
    const send = vi.fn(() => 'started' as const);
    const close = vi.fn(async () => {});
    const respond = vi.fn(() => 'resolved');
    const reportErrors = vi.fn();
    opened.push({ ...options, send, close, respond, reportErrors });
    await openGate;
    return {
      id: options.sessionId ?? '',
      status: 'idle' as const,
      hooks: true,
      claudeSessionId: undefined,
      send,
      respond,
      reportErrors,
      interrupt: () => true,
      terminate: () => {},
      close,
    };
  }) as unknown as typeof openClaudeSession;
  const reports: unknown[] = [];
  const service = createClaudeService({
    dataDir,
    report: (r) => reports.push(r),
    programs: async () => ({ claude: programs.claude, hooks: undefined }),
    defaults: async () => DEFAULTS,
    open,
    prepareTurn,
    worktree: async (root) => ({ key: root.toLowerCase(), name: 'ws', branch: 'main' }),
    verifyRoot: async () => root.ok,
    ...extra,
  });
  const updates: ClaudeUpdate[] = [];
  return {
    dataDir,
    service,
    opened,
    updates,
    publish: (u: ClaudeUpdate) => updates.push(u),
    reports,
    root,
  };
}

const NONE = { model: null, effort: null, access: 'manual' } as const;
/** Saved after the first prompt of each opening (5g.1). */
const WORKTREE = { kind: 'worktree', name: 'ws', branch: 'main' } as const;
const DEFAULTS = { model: 'opus', effort: null };

describe('Claude service', () => {
  it('waits for the first checkpoint and refuses sends while Git or Claude is busy', async () => {
    const checkpoint = { id: OTHER, at: '2026-11-18T00:00:00.000Z' };
    const start = { checkpoint, baseline: { kind: 'checkpoint' as const, id: OTHER } };
    let ready!: (value: typeof start) => void;
    const gate = new Promise<typeof start>((resolve) => {
      ready = resolve;
    });
    const prepare = vi.fn<NonNullable<Parameters<typeof createClaudeService>[0]['prepareTurn']>>();
    prepare.mockRejectedValueOnce(new GitFailure('busy'));
    prepare.mockReturnValueOnce(gate);
    prepare.mockResolvedValue(null);
    const { service, opened, publish, updates } = setup(undefined, undefined, prepare);
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    expect(await service.send(1, ID, 'first')).toBe('checkpoint-busy');
    const sending = service.send(1, ID, 'first');
    expect(opened[0]?.send).not.toHaveBeenCalled();
    expect(await service.send(1, ID, 'concurrent')).toBe('busy');
    ready(start);
    await expect(sending).resolves.toBe('started');
    expect(updates).toContainEqual({ kind: 'checkpoint', checkpoint, id: ID });
    await expect(service.send(1, ID, 'second')).resolves.toBe('started');
    expect(prepare).toHaveBeenLastCalledWith('C:\\ws', WS, expect.any(Function), false, 'c:\\ws');
    await service.closeAll();
  });

  it.each([
    [new GitFailure('unsupported'), 'unsupported', undefined],
    [new GitFailure('too-large'), 'too-large', 'too-large'],
    [
      new GitFailure('failed', 'git update-ref exited with code 128'),
      'failed',
      'git update-ref exited with code 128',
    ],
    [new Error('Private process output'), 'failed', 'failed'],
  ])(
    'starts the turn and stores only the checkpoint error code for %s',
    async (error, code, detail) => {
      const prepare = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(null);
      const { service, opened, publish, updates, reports } = setup(undefined, undefined, prepare);
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      expect(await service.send(1, ID, 'first')).toBe('started');
      expect(opened[0]?.send).toHaveBeenCalledWith('first', NONE);
      const warning = { kind: 'checkpoint-warning', code };
      expect(updates).toContainEqual({ ...warning, id: ID });
      expect(reports).toEqual(
        detail
          ? [
              {
                origin: 'main',
                source: 'git',
                kind: 'claude-setup',
                name: 'CheckpointFailed',
                message: `Could not save the Git checkpoint (${detail})`,
              },
            ]
          : [],
      );
      expect(await service.send(1, ID, 'second')).toBe('started');
      expect(prepare).toHaveBeenLastCalledWith('C:\\ws', WS, expect.any(Function), false, 'c:\\ws');
      await service.closeAll();
      const [saved] = await service.listHistory(WS);
      expect((await service.readHistory(WS, saved!.id))?.records).toEqual([
        { kind: 'prompt', text: 'first' },
        WORKTREE,
        warning,
        { kind: 'prompt', text: 'second' },
      ]);
    },
  );

  it('refuses a send if workspace validation fails during checkpoint preparation', async () => {
    const prepare = vi.fn().mockRejectedValue(new GitFailure('workspace-unavailable'));
    const { service, opened, publish } = setup(undefined, undefined, prepare);
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    expect(await service.send(1, ID, 'first')).toBe('workspace-unavailable');
    expect(opened[0]?.send).not.toHaveBeenCalled();
    await service.closeAll();
  });
  it('binds a session to the window that opened it', async () => {
    const { service, opened, publish } = setup();
    await expect(service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish)).resolves.toBe(
      'started',
    );
    expect(opened[0]).toMatchObject({ sessionId: ID, cwd: 'C:\\ws' });
    expect(await service.send(2, ID, 'hi')).toBe('closed');
    expect(service.interrupt(2, ID)).toBe(false);
    await expect(service.close(2, ID)).resolves.toBe(false);
    expect(opened[0]?.send).not.toHaveBeenCalled();
    expect(await service.send(1, ID, 'hi')).toBe('started');
    expect(opened[0]?.send).toHaveBeenCalledWith('hi', NONE);
    await service.closeAll();
  });

  it('sends only while the session’s root still resolves to the same folder', async () => {
    const { service, opened, publish, root } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    root.ok = false;
    expect(await service.send(1, ID, 'hi')).toBe('workspace-unavailable');
    expect(opened[0]?.send).not.toHaveBeenCalled();
  });

  it('accepts permission decisions only from the session owner on its own root', async () => {
    const { service, opened, publish, root } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    const decision = { id: ID, requestId: OTHER, choice: 'approve' as const };
    expect(await service.respond(2, decision)).toBe('stale');
    root.ok = false;
    expect(await service.respond(1, decision)).toBe('failed');
    expect(opened[0]?.respond).not.toHaveBeenCalled();
    root.ok = true;
    expect(await service.respond(1, decision)).toBe('resolved');
    // no native dialog in this service: an edit would never be confirmed
    expect(opened[0]?.respond).toHaveBeenCalledWith(OTHER, 'approve', undefined, undefined);
  });

  it('confirms edited arguments in the dialog of the window that owns the session', async () => {
    const confirmEdit = vi.fn(async () => true);
    const { service, opened, publish } = setup(undefined, undefined, undefined, { confirmEdit });
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    const edit = { kind: 'bash' as const, command: 'echo two' };
    await service.respond(1, { id: ID, requestId: OTHER, choice: 'approve', edit });
    const call = opened[0]!.respond.mock.calls[0]!;
    expect(call.slice(0, 3)).toEqual([OTHER, 'approve', edit]);
    // the session asks with the final arguments; the service adds the owner and the worktree
    await call[3]({ tool: 'Bash', summary: 'echo two' });
    expect(confirmEdit).toHaveBeenCalledWith(1, {
      tool: 'Bash',
      summary: 'echo two',
      worktree: expect.objectContaining({ kind: 'worktree' }),
    });
  });

  it('refuses a reused id, too many sessions and a missing claude', async () => {
    const { service, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await expect(service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish)).resolves.toBe(
      'limit',
    );
    for (let i = 1; i < 4; i++)
      await service.start(1, { id: `${ID.slice(0, -1)}${i}`, workspaceId: WS }, 'C:\\ws', publish);
    await expect(service.start(1, { id: OTHER, workspaceId: WS }, 'C:\\ws', publish)).resolves.toBe(
      'limit',
    );

    const none = setup({ claude: undefined });
    await expect(
      none.service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', none.publish),
    ).resolves.toBe('claude-unavailable');
  });

  it('answers configure only once the session is open, then for any turn state (phase 5f)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, opened, publish } = setup(undefined, gate);
    const starting = service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    // opening: the catalog is not final yet, a choice could be overwritten
    expect(await service.configure(1, { id: ID, model: 'sonnet', effort: null })).toBe('closed');
    release();
    await expect(starting).resolves.toBe('started');
    expect(await service.configure(1, { id: ID, model: 'sonnet', effort: null })).toBe('applied');
    // a turn in progress keeps its arguments; the choice waits for the next turn
    opened[0]!.send.mockImplementation(() => 'started');
    expect(await service.send(1, ID, 'one')).toBe('started');
    expect(await service.configure(1, { id: ID, model: 'haiku', effort: 'low' })).toBe('applied');
    expect(opened[0]?.send).toHaveBeenLastCalledWith('one', {
      model: 'sonnet',
      effort: null,
      access: 'manual',
    });
    expect(await service.send(1, ID, 'two')).toBe('started');
    expect(opened[0]?.send).toHaveBeenLastCalledWith('two', {
      model: 'haiku',
      effort: 'low',
      access: 'manual',
    });
    await service.close(1, ID);
    expect(await service.configure(1, { id: ID, model: 'opus', effort: null })).toBe('closed');
  });

  it.each([
    ['a model outside the catalog', { model: 'gpt-6.2-sol', effort: 'high' }, NONE],
    ['an effort the model does not take', { model: 'sonnet', effort: 'ultra' }, NONE],
    ['a credential-like model', { model: `sk-ant-${'a'.repeat(30)}`, effort: null }, NONE],
    [
      'a valid choice',
      { model: 'sonnet', effort: 'high' },
      { model: 'sonnet', effort: 'high', access: 'manual' },
    ],
  ])('resumes a saved session with %s (phase 5f)', async (_name, saved, expected) => {
    const { dataDir, service, opened, updates, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await service.send(1, ID, 'before');
    await service.closeAll();
    const [summary] = await service.listHistory(WS);
    const changed = {
      schemaVersion: SCHEMA_VERSION,
      type: 'session.configChanged',
      id: `${ID}:0`,
      sessionId: ID,
      seq: 0,
      timestamp: '2026-11-27T10:00:00.000Z',
      source: 'app',
      provider: 'claude',
      agentId: 'main',
      ...(saved.model === null ? {} : { model: saved.model }),
      ...(saved.effort === null ? {} : { effort: saved.effort }),
      by: 'user',
    };
    const file = join(dataDir, 'claude-history', WS, `${summary!.id}.jsonl`);
    writeFileSync(
      file,
      `${JSON.stringify({ kind: 'events', events: [changed] })}\n{"kind":"resume","id":"abc-123"}\n`,
      { flag: 'a' },
    );
    updates.length = 0;
    await expect(
      service.start(1, { id: OTHER, workspaceId: WS, historyId: summary!.id }, 'C:\\ws', publish),
    ).resolves.toBe('started');
    const config = updates.find((u) => u.kind === 'config');
    expect(config?.kind === 'config' && config.catalog.current).toEqual(expected);
    const ids = config?.kind === 'config' ? config.catalog.models.map((m) => m.id) : [];
    expect(ids).not.toContain(saved.model === 'sonnet' ? 'none' : saved.model);
    const resumed = opened.at(-1);
    // the saved access always comes back as the last runs' level, even without a valid model
    expect(resumed?.resumeConfig).toEqual(expected);
    expect(await service.send(1, OTHER, 'after')).toBe('started');
    expect(resumed?.send).toHaveBeenLastCalledWith('after', expected);
    await service.closeAll();
  });

  it('applies only model and effort choices of the catalog, from the next turn (phase 5f)', async () => {
    const { service, opened, updates, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    const config = updates.find((u) => u.kind === 'config');
    expect(config).toMatchObject({ id: ID, catalog: { defaults: DEFAULTS, current: NONE } });
    const ids = config?.kind === 'config' ? config.catalog.models.map((m) => m.id) : [];
    expect(ids).toEqual(['fable', 'opus', 'sonnet', 'haiku']);

    expect(await service.configure(2, { id: ID, model: 'sonnet', effort: 'high' })).toBe('closed');
    expect(await service.configure(1, { id: ID, model: 'gpt-6.2-sol', effort: null })).toBe(
      'invalid',
    );
    expect(await service.configure(1, { id: ID, model: 'sonnet', effort: 'ultra' })).toBe(
      'invalid',
    );
    expect(await service.configure(1, { id: ID, model: 'sonnet', effort: 'high' })).toBe('applied');
    const choice = { model: 'sonnet', effort: 'high', access: 'manual' } as const;
    expect(updates.at(-1)).toMatchObject({ kind: 'config', catalog: { current: choice } });
    const published = updates.length;
    expect(await service.configure(1, { id: ID, ...choice })).toBe('applied');
    expect(updates).toHaveLength(published); // unchanged: no new update

    expect(await service.send(1, ID, 'hi')).toBe('started');
    expect(opened[0]?.send).toHaveBeenLastCalledWith('hi', choice);
    expect(await service.configure(1, { id: ID, model: null, effort: null })).toBe('applied');
    expect(await service.send(1, ID, 'again')).toBe('started');
    expect(opened[0]?.send).toHaveBeenLastCalledWith('again', NONE);
    await service.closeAll();
  });

  it('keeps the last chosen model and effort when a session resumes (phase 5f)', () => {
    const changed = (model: string | undefined, by: 'user' | 'provider'): AgentEvent => ({
      schemaVersion: SCHEMA_VERSION,
      type: 'session.configChanged',
      id: 'e',
      sessionId: ID,
      seq: 0,
      timestamp: '2026-11-27T10:00:00.000Z',
      source: 'app',
      provider: 'claude',
      agentId: 'main',
      ...(model === undefined ? {} : { model }),
      effort: 'max',
      by,
    });
    expect(lastChosenConfig([{ kind: 'prompt', text: 'x' }])).toBeUndefined();
    expect(
      lastChosenConfig([
        { kind: 'events', events: [changed('opus', 'user')] },
        { kind: 'events', events: [changed('haiku', 'provider')] },
      ]),
    ).toEqual({ model: 'opus', effort: 'max', access: 'manual' });
    expect(
      lastChosenConfig([
        { kind: 'events', events: [changed('opus', 'user'), changed(undefined, 'user')] },
      ]),
    ).toEqual({ model: null, effort: 'max', access: 'manual' });
  });

  it('splits event bursts into bounded updates', async () => {
    const { service, opened, updates, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    opened[0]?.onEvents(Array.from({ length: 450 }, () => ({}) as AgentEvent));
    const sizes = updates
      .filter((u) => u.kind === 'events')
      .map((u) => (u.kind === 'events' ? u.events.length : 0));
    expect(sizes).toEqual([200, 200, 50]);
    expect(updates[0]).toEqual({ kind: 'status', id: ID, status: 'idle', hooks: true });
  });

  it('publishes and saves the prompt before synchronous events on every accepted turn', async () => {
    const { service, opened, updates, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    const event = (seq: number): AgentEvent => ({
      schemaVersion: SCHEMA_VERSION,
      type: 'session.started',
      id: `event-${seq}`,
      sessionId: ID,
      seq,
      timestamp: '2026-11-18T10:00:00.000Z',
      source: 'stream',
      provider: 'claude',
      agentId: 'main',
    });
    const session = opened[0]!;
    session.send.mockImplementationOnce(() => 'busy');
    session.send.mockImplementationOnce(() => {
      session.onEvents([event(0)]);
      throw new Error('Could not spawn Claude');
    });
    let seq = 0;
    session.send.mockImplementation(() => {
      session.onEvents([event(seq++)]);
      return 'started';
    });
    expect(await service.send(1, ID, 'skip this')).toBe('busy');
    await expect(service.send(1, ID, 'skip this too')).rejects.toThrow('Could not spawn Claude');
    expect(await service.send(1, ID, 'first prompt')).toBe('started');
    expect(await service.send(1, ID, 'second prompt')).toBe('started');
    const records = [
      { kind: 'prompt', text: 'first prompt' },
      WORKTREE,
      { kind: 'events', events: [event(0)] },
      { kind: 'prompt', text: 'second prompt' },
      { kind: 'events', events: [event(1)] },
    ];
    // the worktree went to the chat when the session opened: it is saved, not sent again
    expect(updates.slice(3)).toEqual(
      records.filter((record) => record !== WORKTREE).map((record) => ({ ...record, id: ID })),
    );
    const [summary] = await service.listHistory(WS);
    expect(summary?.title).toBe('first prompt');
    await expect(service.readHistory(WS, summary!.id)).resolves.toEqual({
      records,
      resumable: false,
    });
  });

  it('isolates history by workspace and ignores an invalid native resume ID', async () => {
    const { dataDir, service, publish } = setup();
    const otherWorkspace = 'b'.repeat(64);
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await service.start(1, { id: OTHER, workspaceId: otherWorkspace }, 'C:\\other', publish);
    await service.send(1, ID, 'private to workspace A');
    await service.send(1, OTHER, 'private to workspace B');
    await service.closeAll();
    const [summary] = await service.listHistory(WS);
    expect(summary?.title).toBe('private to workspace A');
    expect((await service.listHistory(otherWorkspace)).map(({ title }) => title)).toEqual([
      'private to workspace B',
    ]);
    await expect(service.readHistory(otherWorkspace, summary!.id)).resolves.toBeNull();
    const dir = join(dataDir, 'claude-history', WS);
    expect(readdirSync(dir)).toEqual([`${summary!.id}.jsonl`]);
    writeFileSync(join(dir, `${summary!.id}.jsonl`), '{"kind":"resume","id":"--x"}\n', {
      flag: 'a',
    });
    await expect(service.readHistory(WS, summary!.id)).resolves.toEqual({
      records: [{ kind: 'prompt', text: 'private to workspace A' }, WORKTREE],
      resumable: false,
    });
    await expect(
      service.start(1, { id: ID, workspaceId: WS, historyId: summary!.id }, 'C:\\ws', publish),
    ).resolves.toBe('history-unavailable');
  });

  it('reads history saved with schema version 1 through the migration', async () => {
    const { dataDir, service, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await service.send(1, ID, 'before the upgrade');
    await service.closeAll();
    const [summary] = await service.listHistory(WS);
    const v1 = {
      schemaVersion: 1,
      type: 'session.started',
      id: 'old-0',
      sessionId: ID,
      seq: 0,
      timestamp: '2026-11-18T10:00:00.000Z',
      source: 'stream',
      provider: 'claude',
      agentId: 'main',
    };
    writeFileSync(
      join(dataDir, 'claude-history', WS, `${summary!.id}.jsonl`),
      `${JSON.stringify({ kind: 'events', events: [v1] })}\n`,
      { flag: 'a' },
    );
    await expect(service.readHistory(WS, summary!.id)).resolves.toEqual({
      records: [
        { kind: 'prompt', text: 'before the upgrade' },
        WORKTREE,
        { kind: 'events', events: [{ ...v1, schemaVersion: SCHEMA_VERSION }] },
      ],
      resumable: false,
    });
  });

  it('adds terminal errors to the open sessions of the same window and workspace', async () => {
    const { service, opened, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await service.start(2, { id: OTHER, workspaceId: WS }, 'C:\\ws', publish);
    const errors: ErrorDraft[] = [
      { origin: 'terminal', language: 'node', message: 'Error: x', frames: [] },
    ];
    const at = new Date('2026-11-26T10:00:00.000Z');
    service.reportErrors(1, WS, errors, at);
    service.reportErrors(1, 'b'.repeat(64), errors, at);
    expect(opened[0]?.reportErrors).toHaveBeenCalledTimes(1);
    expect(opened[0]?.reportErrors).toHaveBeenCalledWith(errors, at);
    expect(opened[1]?.reportErrors).not.toHaveBeenCalled();
    await service.closeAll();
  });

  it('closes the sessions of a window that goes away', async () => {
    const { service, opened, publish } = setup();
    await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await service.start(2, { id: OTHER, workspaceId: WS }, 'C:\\ws', publish);
    await service.closeOwner(1);
    expect(opened[0]?.close).toHaveBeenCalled();
    expect(opened[1]?.close).not.toHaveBeenCalled();
    expect(await service.send(1, ID, 'hi')).toBe('closed');
    await service.closeAll();
    expect(opened[1]?.close).toHaveBeenCalled();
  });

  it('waits for an opening session to be closed during shutdown', async () => {
    let finishOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishOpen = resolve;
    });
    const { service, opened, publish } = setup(undefined, gate);
    const start = service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    void service.closeOwner(1);
    const shutdownDone = vi.fn();
    const shutdown = service.closeAll().then(shutdownDone);
    await new Promise((resolve) => setImmediate(resolve));
    expect(shutdownDone).not.toHaveBeenCalled();
    finishOpen();
    await expect(start).resolves.toBe('failed');
    await shutdown;
    expect(opened[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('reports a session that cannot open', async () => {
    const { service, reports, publish } = setup();
    const failing = createClaudeService({
      dataDir: mkdtempSync(join(tmpdir(), 'cc-svc-')),
      report: (r) => reports.push(r),
      programs: async () => ({ claude: { command: 'claude.exe', args: [] } }),
      open: (async () => {
        throw new Error('pipe busy');
      }) as unknown as typeof openClaudeSession,
    });
    await expect(failing.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish)).resolves.toBe(
      'failed',
    );
    expect(reports).toEqual([
      expect.objectContaining({
        kind: 'claude-setup',
        message: expect.stringContaining('pipe busy'),
      }),
    ]);
    expect(service).toBeDefined();
  });

  describe('access levels (phase 5j.1)', () => {
    const FULL_ASKED = {
      provider: 'claude',
      worktree: { kind: 'worktree', name: 'ws', branch: 'main' },
    };
    const configs = (updates: ClaudeUpdate[]) => updates.filter((u) => u.kind === 'config');
    const full = { id: ID, model: null, effort: null, access: 'full' } as const;

    it('starts new sessions at the default level, never at full', async () => {
      for (const [defaultAccess, expected] of [
        ['auto-edit', 'auto-edit'],
        ['full', 'manual'],
      ] as const) {
        const { service, opened, updates, publish } = setup(undefined, undefined, undefined, {
          preferences: async () => ({ defaultAccess }) as never,
        });
        await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
        expect(configs(updates)[0]).toMatchObject({
          catalog: { current: { access: expected } },
        });
        await service.send(1, ID, 'hi');
        expect(opened[0]?.send).toHaveBeenLastCalledWith('hi', { ...NONE, access: expected });
        await service.closeAll();
      }
    });

    it('moves to full only after the native confirmation, every time', async () => {
      const confirm = vi.fn(async () => false);
      const { service, opened, updates, publish } = setup(undefined, undefined, undefined, {
        confirmFullAccess: confirm,
      });
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      expect(await service.configure(1, full)).toBe('cancelled');
      expect(confirm).toHaveBeenLastCalledWith(1, FULL_ASKED);
      expect(configs(updates).at(-1)).toMatchObject({ catalog: { current: { access: 'manual' } } });
      confirm.mockResolvedValueOnce(true);
      expect(await service.configure(1, full)).toBe('applied');
      expect(configs(updates).at(-1)).toMatchObject({ catalog: { current: { access: 'full' } } });
      await service.send(1, ID, 'go');
      expect(opened[0]?.send).toHaveBeenLastCalledWith('go', { ...NONE, access: 'full' });
      // staying at full asks nothing; leaving it and coming back asks again
      expect(await service.configure(1, full)).toBe('applied');
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(await service.configure(1, { ...full, access: 'auto-edit' })).toBe('applied');
      expect(await service.configure(1, full)).toBe('cancelled');
      expect(confirm).toHaveBeenCalledTimes(3);
      // a model change alone keeps the level
      expect(await service.configure(1, { id: ID, model: 'sonnet', effort: null })).toBe('applied');
      expect(configs(updates).at(-1)).toMatchObject({
        catalog: { current: { model: 'sonnet', access: 'auto-edit' } },
      });
      // only the window that owns the session can ask
      expect(await service.configure(2, full)).toBe('closed');
      expect(confirm).toHaveBeenCalledTimes(3);
      await service.closeAll();
    });

    it('never applies full without a confirmation, nor one answered too late', async () => {
      const bare = setup();
      await bare.service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', bare.publish);
      expect(await bare.service.configure(1, full)).toBe('invalid');
      await bare.service.closeAll();

      let answer!: (yes: boolean) => void;
      const confirm = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
      const { service, updates, publish } = setup(undefined, undefined, undefined, {
        confirmFullAccess: confirm,
      });
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      const asking = service.configure(1, full);
      // while the dialog is open nothing else changes the level, and no second dialog opens
      expect(await service.configure(1, full)).toBe('cancelled');
      expect(await service.configure(1, { ...full, access: 'auto-edit' })).toBe('cancelled');
      expect(confirm).toHaveBeenCalledTimes(1);
      answer(true);
      expect(await asking).toBe('applied');

      // a session closed while the dialog is open stays closed
      expect(await service.configure(1, { ...full, access: 'manual' })).toBe('applied');
      const late = service.configure(1, full);
      await service.close(1, ID);
      answer(true);
      expect(await late).toBe('closed');
      expect(configs(updates).at(-1)).toMatchObject({ catalog: { current: { access: 'manual' } } });
    });

    it('resumes a saved session at its level, except full, which comes back as manual', async () => {
      for (const [saved, expected, notice] of [
        ['auto-edit', 'auto-edit', undefined],
        ['full', 'manual', 'full-not-restored'],
      ] as const) {
        const { dataDir, service, opened, updates, publish } = setup();
        await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
        await service.send(1, ID, 'before');
        await service.closeAll();
        const [summary] = await service.listHistory(WS);
        const changed = {
          schemaVersion: SCHEMA_VERSION,
          type: 'session.configChanged',
          id: `${ID}:0`,
          sessionId: ID,
          seq: 0,
          timestamp: '2026-12-01T10:00:00.000Z',
          source: 'app',
          provider: 'claude',
          agentId: 'main',
          access: saved,
          by: 'user',
        };
        writeFileSync(
          join(dataDir, 'claude-history', WS, `${summary!.id}.jsonl`),
          `${JSON.stringify({ kind: 'events', events: [changed] })}\n{"kind":"resume","id":"abc-123"}\n`,
          { flag: 'a' },
        );
        updates.length = 0;
        await service.start(
          1,
          { id: OTHER, workspaceId: WS, historyId: summary!.id },
          'C:\\ws',
          publish,
        );
        const config = configs(updates)[0];
        expect(config).toMatchObject({ catalog: { current: { access: expected } } });
        expect(config?.kind === 'config' ? config.notice : 'none').toBe(notice);
        // the runs before used the saved level: the first run reports the change from it
        expect(opened.at(-1)?.resumeConfig).toMatchObject({ access: saved });
        await service.send(1, OTHER, 'after');
        expect(opened.at(-1)?.send).toHaveBeenLastCalledWith('after', {
          ...NONE,
          access: expected,
        });
        await service.closeAll();
      }
    });

    it('resumes a session without a recorded level at manual, whatever the default', async () => {
      const { dataDir, service, opened, updates, publish } = setup(
        undefined,
        undefined,
        undefined,
        { preferences: async () => ({ defaultAccess: 'auto-edit' }) },
      );
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      await service.send(1, ID, 'before');
      await service.closeAll();
      const [summary] = await service.listHistory(WS);
      writeFileSync(
        join(dataDir, 'claude-history', WS, `${summary!.id}.jsonl`),
        '{"kind":"resume","id":"abc-123"}\n',
        { flag: 'a' },
      );
      updates.length = 0;
      await service.start(
        1,
        { id: OTHER, workspaceId: WS, historyId: summary!.id },
        'C:\\ws',
        publish,
      );
      expect(configs(updates)[0]).toMatchObject({ catalog: { current: { access: 'manual' } } });
      await service.send(1, OTHER, 'after');
      expect(opened.at(-1)?.send).toHaveBeenLastCalledWith('after', { ...NONE, access: 'manual' });
      await service.closeAll();
    });

    it('drops to manual with a notice when the CLI refuses the level', async () => {
      const { service, opened, updates, publish } = setup(undefined, undefined, undefined, {
        confirmFullAccess: async () => true,
      });
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      await service.configure(1, full);
      opened[0]?.onAccessRefused?.('full-disabled');
      expect(configs(updates).at(-1)).toMatchObject({
        catalog: { current: { access: 'manual' } },
        notice: 'full-disabled',
      });
      await service.send(1, ID, 'next');
      expect(opened[0]?.send).toHaveBeenLastCalledWith('next', { ...NONE, access: 'manual' });
      await service.closeAll();
    });

    it('lists the worktree of each saved session', async () => {
      const { service, publish } = setup();
      await service.start(1, { id: ID, workspaceId: WS }, 'C:\\ws', publish);
      await service.send(1, ID, `long ${'x'.repeat(90_000)}`);
      await service.closeAll();
      expect(await service.listHistory(WS)).toMatchObject([
        { title: expect.stringMatching(/^long x+$/), worktree: { name: 'ws', branch: 'main' } },
      ]);
    });
  });
});
