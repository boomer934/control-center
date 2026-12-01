// Map lab (phase 5b): the map driven by the recorded fixtures at fixed instants, for the visual
// tests, and by a synthetic stream of 500 files at 20 events per second, for the performance
// test. Only in the development and E2E builds (see LAB in shell/route.ts): the fixtures never
// ship in the app.
import { useEffect, useMemo, useState } from 'react';
import { SCHEMA_VERSION, type AgentEvent } from '@control-center/event-schema';
import type { TerminalError } from '@control-center/ipc-contract/terminal';
import {
  PROJECT_MODEL_VERSION,
  type ProjectFile,
  type ProjectSnapshot,
} from '@control-center/project-model/schema';
import { routeParam } from '../shell/route';
import type { ChatProvider } from '../chat/identity';
import { FIXTURE_PROJECT, fixture, projectFile as file } from './labFixtures';
import { makeResolveFile } from './resolve';
import { indexSnapshot } from './visible';
import { LiveMap, type DiffPreview } from './LiveMap';
import { LiveInspection } from './LiveInspection';
import type { SessionStream } from './replay';
import { useSessionTimeline } from './useSessionTimeline';
import { SessionTimeline } from './SessionTimeline';
import type { EventRecord } from './useMapActivity';
import { useReplay } from './useReplay';

type Scene = { fixture?: string; at(events: AgentEvent[]): number };

const startOf = (events: AgentEvent[], target: string, nth = 0) => {
  const calls = events.filter((e) => e.type === 'tool.called' && e.target === target);
  return Date.parse(calls[nth]?.timestamp ?? events[0]!.timestamp);
};

const SCENES: Record<string, Scene> = {
  empty: { at: () => 0 },
  reading: { fixture: 'sessione-01', at: (e) => startOf(e, 'src/cart.js') + 300 },
  writing: { fixture: 'sessione-01', at: (e) => startOf(e, 'test/cart.test.js', 1) + 300 },
  error: { fixture: 'sessione-02', at: (e) => startOf(e, 'src/cart.js') + 300 },
  'file-errors': { at: () => Date.parse(FILE_ERROR_AT) },
  waiting: {
    fixture: 'sessione-07',
    at: (e) => Date.parse(e.find((x) => x.type === 'permission.requested')!.timestamp) + 2000,
  },
  subagent: { fixture: 'sessione-03', at: (e) => startOf(e, 'src/inventory.js') + 300 },
  done: { fixture: 'sessione-01', at: (e) => Date.parse(e.at(-1)!.timestamp) + 5000 },
};

const FAKE_DIFF: DiffPreview = {
  ok: true,
  truncated: false,
  text: [
    'diff --git a/src/cart.js b/src/cart.js',
    '@@ -12,7 +12,6 @@ export function total(items) {',
    '   const sum = items.reduce((acc, item) => acc + item.price, 0);',
    '-  const rounded = Math.round(sum * 100) / 100;',
    '-  return rounded;',
    '+  return Math.round(sum * 100) / 100;',
    ' }',
  ].join('\n'),
};

// ── Performance bench: 500 files on the map, 20 events per second ────────────
const BENCH_DIRS = 10;
const BENCH_PER_DIR = 52;
const BENCH_TOUCHED = 500;
const EVENTS_PER_STREAM_SECOND = 10;

function benchProject(): ProjectSnapshot {
  const files: ProjectFile[] = [];
  for (let d = 0; d < BENCH_DIRS; d++)
    for (let i = 0; i < BENCH_PER_DIR; i++)
      files.push(file(`pkg${d}/src/module-${String(i).padStart(2, '0')}.ts`));
  return {
    version: PROJECT_MODEL_VERSION,
    revision: 1,
    status: 'ready',
    truncated: false,
    progress: { indexed: files.length, parseable: files.length },
    files,
  };
}

let seq = 0;
function event<T extends AgentEvent['type']>(
  provider: ChatProvider,
  type: T,
  agentId: 'main' | 'sub:bench',
  at: number,
  fields: Omit<
    Extract<AgentEvent, { type: T }>,
    | 'schemaVersion'
    | 'id'
    | 'sessionId'
    | 'seq'
    | 'timestamp'
    | 'source'
    | 'provider'
    | 'agentId'
    | 'type'
  >,
): AgentEvent {
  const n = seq++;
  return {
    schemaVersion: SCHEMA_VERSION,
    id: `b${n}`,
    sessionId: provider,
    seq: n,
    timestamp: new Date(at).toISOString(),
    source: 'hooks',
    provider,
    agentId,
    type,
    ...fields,
  } as AgentEvent;
}

function useBench(
  snapshot: ProjectSnapshot,
  running: boolean,
  provider: ChatProvider,
): EventRecord[] {
  const paths = useMemo(
    () => snapshot.files.slice(0, BENCH_TOUCHED).map((f) => f.path),
    [snapshot],
  );
  const [records, setRecords] = useState<EventRecord[]>(() => {
    // Every file read once a minute ago: all 500 are on the map, idle.
    const t = Date.now() - 60_000;
    const events: AgentEvent[] = [
      event(provider, 'session.started', 'main', t, {}),
      event(provider, 'agent.spawned', 'sub:bench', t, { parentAgentId: 'main', name: 'Explore' }),
    ];
    paths.forEach((path, i) => {
      const agent = i % 2 ? 'main' : 'sub:bench';
      const id = `seed${i}`;
      events.push(
        event(provider, 'tool.called', agent, t, {
          toolUseId: id,
          tool: 'Read',
          kind: 'read',
          target: path,
        }),
      );
      events.push(event(provider, 'tool.completed', agent, t + 5, { toolUseId: id }));
      events.push(
        event(provider, 'file.read', agent, t + 5, {
          toolUseId: id,
          file: { path, external: false },
        }),
      );
    });
    return [{ kind: 'events', events }];
  });

  useEffect(() => {
    if (!running) return;
    let n = 0;
    const timer = setInterval(() => {
      // Each tick is one event: calls open, then complete with their file event.
      const i = n++;
      const call = Math.floor(i / 3);
      const path = paths[(call * 37) % paths.length]!;
      const agent = call % 2 ? 'main' : 'sub:bench';
      const id = `live${call}`;
      const write = call % 4 === 0;
      const now = Date.now();
      const step = i % 3;
      const e =
        step === 0
          ? event(provider, 'tool.called', agent, now, {
              toolUseId: id,
              tool: write ? 'Edit' : 'Read',
              kind: write ? 'write' : 'read',
              target: path,
            })
          : step === 1
            ? event(provider, 'tool.completed', agent, now, { toolUseId: id })
            : write
              ? event(provider, 'file.written', agent, now, {
                  toolUseId: id,
                  file: { path, external: false },
                  op: 'edit',
                  diff: { add: 2, del: 1 },
                })
              : event(provider, 'file.read', agent, now, {
                  toolUseId: id,
                  file: { path, external: false },
                });
      setRecords((previous) => [...previous, { kind: 'events', events: [e] }]);
    }, 1000 / EVENTS_PER_STREAM_SECOND);
    return () => clearInterval(timer);
  }, [running, paths, provider]);

  return records;
}

const fixtureIndex = indexSnapshot(FIXTURE_PROJECT);
const resolveFixtureFile = makeResolveFile(fixtureIndex.byPath);

const FILE_ERROR_AT = '2026-11-19T10:00:00Z';
const FILE_ERRORS: TerminalError[] = ['docs/api.md', 'test/cart.test.js'].map((path) => ({
  origin: 'terminal',
  language: 'node',
  message: 'TypeError: Cannot read properties of undefined',
  file: { path, external: false },
  line: 2,
  frames: [],
  at: FILE_ERROR_AT,
}));

function Bench() {
  const snapshot = useMemo(benchProject, []);
  const index = useMemo(() => indexSnapshot(snapshot), [snapshot]);
  const resolveFile = useMemo(() => makeResolveFile(index.byPath), [index]);
  const [running, setRunning] = useState(false);
  const [provider, setProvider] = useState<ChatProvider>('claude');
  const claude = useBench(snapshot, running, 'claude');
  const codex = useBench(snapshot, running, 'codex');
  const records = provider === 'claude' ? claude : codex;
  const streams = useMemo(
    (): SessionStream[] => [
      {
        identity: { id: 'claude', provider: 'claude', workspaceId: 'claude' },
        records: claude,
        status: 'Working',
        live: true,
      },
      {
        identity: { id: 'codex', provider: 'codex', workspaceId: 'codex' },
        records: codex,
        status: 'Working',
        live: true,
      },
    ],
    [claude, codex],
  );
  const timeline = useSessionTimeline(streams);
  const replay = useReplay([], false, timeline);
  useEffect(() => {
    (window as unknown as { __mapBench?: (on: boolean) => void }).__mapBench = setRunning;
  }, []);
  return (
    <div className="live-view">
      <LiveMap index={index} resolveFile={resolveFile} records={records} at={replay.at} />
      <div className="live-timeline">
        <SessionTimeline
          replay={replay}
          sessionTimeline={timeline}
          activeSession={provider}
          onSwitchSession={(session, mark) => {
            setProvider(session.provider);
            replay.seek(mark?.at, mark);
          }}
        />
      </div>
    </div>
  );
}

function FixtureReplay({ records }: { records: EventRecord[] }) {
  const replay = useReplay(records, true);
  return (
    <>
      <LiveInspection records={records} replay={replay}>
        {(inspection) => (
          <div className="lmap-area">
            <LiveMap
              index={fixtureIndex}
              resolveFile={resolveFixtureFile}
              records={records}
              at={replay.at}
              historical
              inspection={inspection}
            />
          </div>
        )}
      </LiveInspection>
      <div className="live-timeline">
        <SessionTimeline replay={replay} />
      </div>
    </>
  );
}

function labScene() {
  return { scene: routeParam('scene') ?? 'empty', fixtureName: routeParam('fixture') };
}

/** The scene of `#/map-lab?scene=…`, following hash changes that keep the same route. */
function useScene() {
  const [scene, setScene] = useState(labScene);
  useEffect(() => {
    const onHash = () => setScene(labScene());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return scene;
}

export default function MapLab() {
  const { scene, fixtureName } = useScene();
  const chosen = SCENES[scene];
  const source = scene === 'replay' ? fixtureName || 'sessione-03' : chosen?.fixture;
  const events = useMemo(() => {
    if (source !== 'long-command') return source ? fixture(source) : [];
    const at = Date.parse('2026-01-01T10:00:00Z');
    return [
      event('claude', 'session.started', 'main', at, {}),
      event('claude', 'tool.called', 'main', at + 100, {
        toolUseId: 'long-command',
        tool: 'Bash',
        kind: 'shell',
        target: `npm run test -- ${'--include src/components/AgentPanel.test.tsx '.repeat(5).trim()}`,
      }),
    ];
  }, [source]);
  const records = useMemo<EventRecord[]>(
    () => (events.length ? [{ kind: 'events', events }] : []),
    [events],
  );
  const at = useMemo(
    () => (chosen && events.length ? chosen.at(events) : undefined),
    [chosen, events],
  );
  return (
    <div
      className="live-view map-lab"
      data-focus-scope="live"
      data-testid="map-lab"
      data-scene={scene}
    >
      {scene === 'replay' ? (
        <FixtureReplay key={source} records={records} />
      ) : (
        <div className="lmap-area">
          {scene === 'bench' ? (
            <Bench />
          ) : chosen ? (
            <LiveMap
              key={scene}
              index={fixtureIndex}
              resolveFile={resolveFixtureFile}
              records={records}
              errors={scene === 'file-errors' ? FILE_ERRORS : undefined}
              at={at ?? Date.parse('2026-11-19T10:00:00Z')}
              pendingPermission={false}
              loadDiff={() => Promise.resolve(FAKE_DIFF)}
            />
          ) : (
            <p className="shell-muted">
              Unknown scene. Use one of: {[...Object.keys(SCENES), 'bench', 'replay'].join(', ')}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
