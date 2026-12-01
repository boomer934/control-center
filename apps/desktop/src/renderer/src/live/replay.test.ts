import { describe, expect, it } from 'vitest';
import { HOLD_MS, MapActivity } from './activity';
import { fixture } from './labFixtures';
import { buildSessionTimeline, buildTimeline, ReplayActivity } from './replay';

describe('replay projection', () => {
  it.each(['sessione-01', 'sessione-02', 'sessione-03', 'sessione-07'])(
    'matches the live map fed only the events up to a seek in %s',
    (name) => {
      const events = fixture(name);
      const times = events.map((event) => Date.parse(event.timestamp));
      const instants = [...new Set(times.flatMap((time) => [time - 1, time, time + HOLD_MS]))].sort(
        (a, b) => a - b,
      );
      const replay = new ReplayActivity([{ kind: 'events', events }]);
      for (const at of [...instants, ...instants.toReversed()]) {
        const expected = new MapActivity();
        expected.apply(events.filter((_, index) => times[index]! <= at));
        expect(replay.viewAt(at)).toEqual(expected.viewAt(at));
      }
    },
  );

  it('shows a file diff only from the write event onward, including after a rewind', () => {
    const events = fixture('sessione-01');
    const write = events.find(
      (event) => event.type === 'file.written' && event.file.path === 'src/index.js',
    )!;
    const replay = new ReplayActivity([{ kind: 'events', events }]);
    const at = Date.parse(write.timestamp);
    expect(replay.viewAt(at).files.get('src/index.js')?.diff).toEqual({ add: 1, del: 1 });
    expect(replay.viewAt(at - 1).files.get('src/index.js')?.diff).toBeUndefined();
    expect(replay.viewAt(at).files.get('src/index.js')?.writes).toBe(1);
  });

  it('ends an unfinished write in the Agents panel at the session boundary', () => {
    const [base] = fixture('sessione-01');
    const start = Date.parse(base!.timestamp);
    const end = start + 100;
    const replay = new ReplayActivity([
      {
        kind: 'events',
        events: [
          {
            ...base!,
            type: 'tool.called',
            toolUseId: 'write',
            tool: 'Edit',
            kind: 'write',
            target: 'src/index.js',
          },
          {
            ...base!,
            type: 'session.ended',
            timestamp: new Date(end).toISOString(),
            ok: false,
          },
        ],
      },
    ]);
    const options = { exactAgentLifecycle: true };
    expect(replay.viewAt(end - 1, options).agents[0]).toMatchObject({
      alive: true,
      state: 'writing',
      action: { toolUseId: 'write' },
    });
    const finished = replay.viewAt(end, options);
    expect(finished.agents[0]).toMatchObject({ alive: false, state: 'done' });
    expect(finished.agents[0]?.action).toBeUndefined();
    expect(finished.files.get('src/index.js')?.state).toBe('writing');
  });
});

describe('timeline lanes', () => {
  it('keeps identical agent, path and tool ids in their original sessions', () => {
    const events = fixture('sessione-01');
    const timeline = buildSessionTimeline(
      (['claude', 'codex'] as const).map((provider) => ({
        identity: {
          id: provider,
          workspaceId: provider,
          provider,
          worktree: { kind: 'worktree', name: `${provider}-tree`, branch: provider },
        },
        records: [{ kind: 'events', events: events.map((event) => ({ ...event, provider })) }],
        status: 'Ready',
      })),
    )!;
    expect(timeline.lanes.map((lane) => lane.id)).toEqual(['claude:main', 'codex:main']);
    for (const lane of timeline.lanes) {
      expect(lane.session?.worktree?.branch).toBe(lane.session?.provider);
      const read = lane.marks.find((mark) => mark.label === 'Read · src/cart.js');
      expect(read?.event?.provider).toBe(lane.session?.provider);
      expect(read?.end).toBeGreaterThanOrEqual(read!.at);
    }
  });

  it('scales the shared timeline to open sessions, not to an old replay', () => {
    const events = fixture('sessione-01');
    const days = 3 * 24 * 60 * 60 * 1000;
    const shifted = events.map((event) => ({
      ...event,
      timestamp: new Date(Date.parse(event.timestamp) - days).toISOString(),
    }));
    const stream = (id: string, list: typeof events, live: boolean) => ({
      identity: { id, workspaceId: id, provider: 'claude' as const },
      records: [{ kind: 'events' as const, events: list }],
      status: 'Ready',
      live,
    });
    const own = buildTimeline([{ kind: 'events', events }])!;
    const old = stream('old', shifted, false);
    const timeline = buildSessionTimeline([old, stream('live', events, true)], 'live')!;
    expect([timeline.start, timeline.end]).toEqual([own.start, own.end]);
    expect(timeline.lanes.find((lane) => lane.id === 'old:main')?.marks).toEqual([]);
    // Once the replay is the active session, it sets the scale too.
    expect(buildSessionTimeline([old, stream('live', events, true)], 'old')!.start).toBe(
      Date.parse(shifted[0]!.timestamp),
    );
  });

  it('keeps a single mark per read, with the actual call interval', () => {
    const events = fixture('sessione-01');
    const timeline = buildTimeline([{ kind: 'events', events }])!;
    const marks = timeline.lanes[0]!.marks.filter((mark) => mark.label.includes('src/cart.js'));
    expect(marks).toEqual([
      expect.objectContaining({ label: 'Read · src/cart.js', tone: 'read' }),
      expect.objectContaining({ label: 'Edit · src/cart.js', tone: 'write' }),
    ]);
    expect(marks[0]!.end).toBeGreaterThanOrEqual(marks[0]!.at);
    expect(timeline.stops).toContain(marks[0]!.at);
  });

  it('nests a child lane under its parent and uses the same time axis', () => {
    const events = fixture('sessione-03');
    const timeline = buildTimeline([{ kind: 'events', events }])!;
    const [main, child] = timeline.lanes;
    expect(main).toMatchObject({ id: 'main', name: 'Claude', depth: 0 });
    expect(child).toMatchObject({ parent: 'main', name: 'general-purpose', depth: 1 });
    expect(child?.marks).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: 'Read · src/inventory.js' })]),
    );
    expect(timeline.start).toBe(Date.parse(events[0]!.timestamp));
    expect(timeline.end).toBeGreaterThan(Date.parse(events.at(-1)!.timestamp));
  });
});

describe('test runs on the lane (phase 5i.1)', () => {
  it('marks the start and the outcome of a run on the session lane, and no mark for a diff', () => {
    const events = fixture('sessione-01');
    const last = events.at(-1)!;
    const envelope = {
      schemaVersion: last.schemaVersion,
      sessionId: last.sessionId,
      source: 'app' as const,
      provider: last.provider,
      agentId: 'main' as const,
    };
    const run = {
      runId: '7f1c2a4e-1b2c-4d3e-8f90-0a1b2c3d4e5f',
      suite: 'test',
      worktree: 'CodexTree',
    };
    const at = (ms: number) => new Date(Date.parse(last.timestamp) + ms).toISOString();
    const added = [
      {
        ...envelope,
        ...run,
        id: 'x:1',
        seq: last.seq + 1,
        timestamp: at(1000),
        type: 'test.started',
      },
      {
        ...envelope,
        ...run,
        id: 'x:2',
        seq: last.seq + 2,
        timestamp: at(2000),
        type: 'test.finished',
        outcome: 'failed',
        durationMs: 1000,
        counts: { passed: 0, failed: 1, skipped: 0 },
      },
      {
        ...envelope,
        id: 'x:3',
        seq: last.seq + 3,
        timestamp: at(2000),
        type: 'file.diffAvailable',
        file: { path: 'src/index.js', external: false },
        attributable: false,
      },
    ] as typeof events;
    const timeline = buildTimeline([{ kind: 'events', events: [...events, ...added] }])!;
    const marks = timeline.lanes.find((lane) => lane.id === 'main')!.marks;
    expect(marks.find((mark) => mark.event?.type === 'test.started')).toMatchObject({
      label: 'Tests started · test · CodexTree',
      tone: 'neutral',
    });
    expect(marks.find((mark) => mark.event?.type === 'test.finished')).toMatchObject({
      label: 'Tests failed · test · CodexTree · 0 passed, 1 failed',
      tone: 'error',
      glyph: 's-error',
    });
    expect(marks.some((mark) => mark.event?.type === 'file.diffAvailable')).toBe(false);
  });
});
