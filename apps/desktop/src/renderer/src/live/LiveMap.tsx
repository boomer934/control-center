// The map of the Live view (phase 5b, PIANO §4.3-A): the project as folders and files, lit up by
// what the agents do. React Flow draws the nodes; the agent chips, their links and the import
// links of the hovered file are an overlay in the same coordinates, so they can move with every
// event without touching the node list.
import '@xyflow/react/dist/base.css';
import './map.css';
import './orchestrator.css';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  ViewportPortal,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
  type NodeMouseHandler,
  type OnMoveStart,
} from '@xyflow/react';
import { AnimatePresence } from 'motion/react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { TerminalError } from '@control-center/ipc-contract/terminal';
import { useShortcuts } from '../keys/useShortcuts';
import { useTheme } from '../theme/ThemeProvider';
import { Glyph, Icon } from '../ui/icons';
import { Kbd, Sigil } from '../ui/primitives';
import { configurationLabel, type MapState, type ResolveFile } from './activity';
import { FileIconSprite } from './fileIcons';
import type { Box, MapLayout } from './layout';
import type { MapInspection } from './LiveInspection';
import { MapContext, MiniNode, nodeTypes, type MapContextValue } from './nodes';
import {
  BranchLayer,
  BranchTips,
  OrchestratorColorPicker,
  OrchestratorHub,
  Satellite,
  branchEnd,
  branchPath,
  branchPoints,
  buildBranches,
  hubRoot,
  placeHubs,
  type Point,
} from './orchestrator';
import { useAgents, useStoreRevision, useTemps, type MapStore } from './store';
import { resolveErrorPath } from './resolve';
import { useMapActivity, type EventRecord } from './useMapActivity';
import { useMapLayout } from './useMapLayout';
import {
  buildVisibleMap,
  neighborsOf,
  parentOf,
  type ProjectIndex,
  type VisibleMap,
} from './visible';

/** A patch for the diff preview, or why there is none. */
export type DiffPreview =
  { ok: true; text: string; truncated: boolean } | { ok: false; message: string };

export interface LiveMapProps {
  index: ProjectIndex;
  resolveFile: ResolveFile;
  records: readonly EventRecord[];
  /** Errors the integrated terminals found in this workspace (phase 5e). */
  errors?: readonly TerminalError[];
  pendingPermission?: boolean;
  /** Fixed instant instead of "now" (replay, tests). */
  at?: number;
  historical?: boolean;
  loadDiff?(path: string): Promise<DiffPreview>;
  openDiff?(path: string): void;
  inspection?: MapInspection;
  /** Extra tools on the right of the toolbar (the app info strip). */
  aside?: ReactNode;
}

const GUTTER = 64;
const TEMP_W = 240;
const FIT_PADDING = 0.06;
const FOLLOW_ZOOM = 0.9;
const DIFF_DELAY_MS = 350;
const DIFF_LINES = 30;
const DENSE_FILES = 120;

const LEGEND: MapState[] = ['idle', 'reading', 'writing', 'running', 'waiting', 'error', 'done'];
const EDGE: Partial<Record<MapState, string>> = {
  reading: 'e e-read',
  writing: 'e e-write',
  error: 'e e-err',
  waiting: 'e e-attach w',
};

// Props of <ReactFlow> keep their identity across renders: React Flow hands them to every node
// wrapper, so a new array or handler on each event would re-render all the nodes (ADR 0013).
const NO_EDGES: Edge[] = [];
const PRO_OPTIONS = { hideAttribution: true };

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const union = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
};

/** Share of the canvas height a fitted map always keeps, however tall the overlays are. */
const MIN_FIT_ROOM = 0.5;

/** How far the overlays reach into the canvas from its top and bottom edges, in pixels. */
function overlayInsets(host: HTMLElement | null): { top: number; bottom: number } {
  if (!host) return { top: 0, bottom: 0 };
  const frame = host.getBoundingClientRect();
  let bottom = 0;
  for (const el of host.querySelectorAll('.legend, .readout, .lmap-mini')) {
    const box = el.getBoundingClientRect();
    if (box.height) bottom = Math.max(bottom, frame.bottom - box.top);
  }
  return { top: 0, bottom };
}

/**
 * The dot of a trip along a link, moved by a transform on the compositor (Web Animations).
 * On a map of 500 nodes, motion that needs the main thread on every frame (an offset-path, or
 * repainting the links) repaints and re-layers the whole map each frame, and a slow CPU then
 * misses frames while the events stream (PROBLEMI_NOTI, 2026-11-26).
 */
function Trip({
  trip,
  reverse,
  state,
  points,
}: {
  /** The target of the trip: a new one starts a trip, later moves of the link do not. */
  trip?: string;
  /** From the node to the chip (reads) instead of toward the node (writes). */
  reverse?: boolean;
  state: MapState;
  points: Point[];
}) {
  // One dot per agent, kept between trips: a new element would be a new compositor layer, and
  // every new layer re-layers the whole map once.
  const dot = useRef<HTMLElement>(null);
  const running = useRef<Animation>(undefined);
  const route = useRef(points);
  route.current = reverse ? [...points].reverse() : points;
  // The colour of the last trip: it ends even if the agent already moved on.
  const tone = useRef(state);
  if (state === 'reading' || state === 'writing') tone.current = state;
  useEffect(() => () => running.current?.cancel(), []);
  useEffect(() => {
    const el = dot.current;
    const stops = route.current;
    if (!el || !trip || stops.length < 2 || reducedMotion()) return;
    running.current?.cancel();
    const lengths = stops
      .slice(1)
      .map(([x, y], i) => Math.hypot(x - stops[i]![0], y - stops[i]![1]));
    const total = lengths.reduce((a, b) => a + b, 0) || 1;
    let run = 0;
    const frames: Keyframe[] = stops.map(([x, y], i) => {
      run += i ? lengths[i - 1]! : 0;
      return { transform: `translate(${x}px, ${y}px)`, offset: run / total };
    });
    frames[0]!.opacity = 1;
    frames.at(-1)!.opacity = 0;
    const style = getComputedStyle(el);
    running.current = el.animate(frames, {
      duration: parseFloat(style.getPropertyValue('--dur-3')) || 300,
      easing: style.getPropertyValue('--ease-io').trim() || 'ease-in-out',
    });
  }, [trip]);
  return <i ref={dot} className={`lmap-trip ${tone.current}`} aria-hidden="true" />;
}

function MapInner(props: LiveMapProps) {
  const {
    index,
    resolveFile,
    records,
    errors,
    pendingPermission,
    at,
    historical,
    loadDiff,
    openDiff,
    aside,
    inspection,
  } = props;
  const inspectNode = useRef(inspection?.inspectNode);
  inspectNode.current = inspection?.inspectNode;
  const canInspect = Boolean(inspection);
  const selectedNode = inspection?.selectedNode;
  const rf = useReactFlow();
  const { density } = useTheme();
  const wrapper = useRef<HTMLDivElement>(null);
  const hasTerminalError = useMemo(
    () => errors?.some((error) => resolveErrorPath(error, resolveFile) !== undefined),
    [errors, resolveFile],
  );
  const showEmpty = !records.length && (historical || !hasTerminalError);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const [folders, setFolders] = useState<ReadonlyMap<string, number>>(new Map());

  const { store, touched } = useMapActivity(records, {
    at,
    historical,
    pendingPermission,
    folders,
    resolveFile,
    ...(historical ? {} : { errors }),
  });
  const visible: VisibleMap = useMemo(
    () => buildVisibleMap(index, touched, { expanded, collapsed, showAll }),
    [index, touched, expanded, collapsed, showAll],
  );

  useEffect(() => {
    const next = new Map<string, number>();
    for (const group of visible.groups) {
      if (group.collapsed) next.set(group.path, group.count);
      for (const item of group.items) if (item.kind === 'folder') next.set(item.path, item.count);
    }
    setFolders(next);
  }, [visible]);

  const aspect = wrapper.current
    ? wrapper.current.clientWidth / Math.max(1, wrapper.current.clientHeight)
    : 1.6;
  const { layout, failed } = useMapLayout(visible, density, aspect);
  const temps = useTemps(store);
  const agents = useAgents(store);

  const laneX = (layout?.w ?? 0) + GUTTER;
  const row = layout?.row ?? 24;
  const tempBoxes = useMemo(
    () =>
      new Map(temps.map((t, i) => [t.id, { x: laneX, y: 16 + i * (row + 8), w: TEMP_W, h: row }])),
    [temps, laneX, row],
  );
  const boxes = useMemo(() => {
    const all = new Map<string, Box>(layout?.abs);
    for (const [id, box] of tempBoxes) all.set(id, box);
    return all;
  }, [layout, tempBoxes]);

  const nodes = useMemo<Node[]>(() => {
    if (!layout) return [];
    const out: Node[] = [];
    const size = (width: number, height: number) => ({
      width,
      height,
      measured: { width, height },
    });
    for (const g of layout.groups)
      out.push({
        id: g.group.id,
        type: 'ctr',
        position: { x: g.x, y: g.y },
        ...size(g.w, g.h),
        data: { group: g.group },
        draggable: false,
        selectable: false,
      });
    for (const it of layout.items)
      out.push({
        id: it.item.id,
        className: it.item.id === selectedNode ? 'map-inspected' : undefined,
        type: it.item.kind,
        parentId: it.parent,
        position: { x: it.x, y: it.y },
        ...size(it.w, it.h),
        data: it.item,
        draggable: false,
        selectable: false,
      });
    for (const [id, box] of tempBoxes)
      out.push({
        id,
        className: id === selectedNode ? 'map-inspected' : undefined,
        type: 'temp',
        position: { x: box.x, y: box.y },
        ...size(box.w, box.h),
        data: { id },
        draggable: false,
        selectable: false,
      });
    return out;
  }, [layout, tempBoxes, selectedNode]);

  // ── The orchestrator and its branches ─────────────────────────────────────
  const hubs = useMemo(() => placeHubs(layout?.w ?? 0, agents), [layout?.w, agents]);
  const origins = useMemo(
    () => new Map(hubs.satellites.map(({ agent, box }) => [agent.id, box])),
    [hubs],
  );
  /** Node that stands for a file: itself, or the folded folder or "+N files" that hides it. */
  const anchorOf = useCallback(
    (path: string): { id: string; box: Box } | undefined => {
      const ids = [`f:${path}`];
      for (let dir = parentOf(path); ; dir = parentOf(dir)) {
        ids.push(`g:${dir}`, `d:${dir}`, `c:${dir}`);
        if (!dir) break;
      }
      for (const id of ids) {
        const box = boxes.get(id);
        if (box) return { id, box };
      }
      return undefined;
    },
    [boxes],
  );
  const branches = useMemo(
    () => (layout ? buildBranches(agents, origins, hubs.main, anchorOf) : []),
    [layout, agents, origins, hubs.main, anchorOf],
  );
  /** What each agent works on now: the link from its hub to that node. */
  const links = useMemo(
    () =>
      [hubs.mainAgent, ...hubs.satellites.map((s) => s.agent)].flatMap((agent) => {
        if (!agent?.target || !agent.alive) return [];
        const origin = origins.get(agent.id) ?? hubs.main;
        const isFile = agent.target.startsWith('f:');
        const anchor = isFile ? anchorOf(agent.target.slice(2)) : undefined;
        const box = isFile ? anchor?.box : boxes.get(agent.target);
        if (!box) return [];
        const from = hubRoot(origin);
        const { at, side } = branchEnd(from, box);
        return [
          {
            agent,
            branch: anchor ? `${origins.has(agent.id) ? agent.id : 'main'}>${anchor.id}` : '',
            d: branchPath(from, at, side),
            points: branchPoints(from, at, side),
            end: at,
          },
        ];
      }),
    [hubs, origins, anchorOf, boxes],
  );
  const dense = visible.files.size > DENSE_FILES;
  const lit = useMemo(() => new Set(links.map((l) => l.branch).filter(Boolean)), [links]);

  // ── Camera: fit, follow ────────────────────────────────────────────────────
  const userMoved = useRef(false);
  const [follow, setFollow] = useState<{ on: boolean; agent?: string; stopped: boolean }>({
    on: false,
    stopped: false,
  });
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);

  const bounds = useCallback((): Box | undefined => {
    if (!layout) return undefined;
    const { main, satellites } = hubs;
    const left = Math.min(0, main.x);
    const top = main.y - 8;
    const right = Math.max(
      layout.w,
      main.x + main.w,
      tempBoxes.size ? laneX + TEMP_W : 0,
      ...satellites.map((s) => s.box.x + s.box.w),
    );
    const bottom = Math.max(layout.h, ...[...tempBoxes.values()].map((b) => b.y + b.h));
    return { x: left, y: top, w: right - left, h: bottom - top };
  }, [layout, tempBoxes, laneX, hubs]);

  const fit = useCallback(
    (animate = true) => {
      const b = bounds();
      if (!b || !width || !height) return;
      // The fitted map stays clear of what floats over the canvas: the key, the readout and the
      // minimap at the bottom, the empty-state note at the top.
      const { top, bottom } = overlayInsets(wrapper.current);
      const room = Math.max(height - top - bottom, height * MIN_FIT_ROOM);
      const zoom = Math.min(
        1,
        width / (b.w * (1 + 2 * FIT_PADDING)),
        room / (b.h * (1 + 2 * FIT_PADDING)),
      );
      const x = (width - b.w * zoom) / 2 - b.x * zoom;
      const y = top + (room - b.h * zoom) / 2 - b.y * zoom;
      void rf.setViewport({ x, y, zoom }, { duration: animate && !reducedMotion() ? 200 : 0 });
    },
    [bounds, width, height, rf],
  );

  // The map opens fitted, and stays fitted while nobody moved it (DESIGN.md, 1b).
  const fittedKey = useRef('');
  const fittedSize = useRef('');
  const fittedFrame = useRef('');
  const inspectionLayout = inspection?.layoutRef;
  useEffect(() => {
    if (!layout || !width || !height || follow.on) return;
    const key = `${layout.key}|${tempBoxes.size > 0}|${hubs.satellites.length}|${showEmpty}`;
    const size = `${width}x${height}`;
    const frameWidth = inspectionLayout?.current?.clientWidth ?? width;
    const frame = `${frameWidth}x${height}`;
    const sameLayout = key === fittedKey.current;
    const sameSize = size === fittedSize.current;
    const sameFrame = frame === fittedFrame.current;
    if (fittedKey.current && userMoved.current) return;
    // An inspector opening or closing changes the canvas width without resizing the live view.
    if (!sameLayout || (!sameSize && !sameFrame)) fit(Boolean(fittedKey.current) && sameSize);
    fittedKey.current = key;
    fittedSize.current = size;
    fittedFrame.current = frame;
  }, [
    layout,
    width,
    height,
    follow.on,
    tempBoxes.size,
    hubs.satellites.length,
    showEmpty,
    fit,
    inspectionLayout,
  ]);

  const present = [
    ...(hubs.mainAgent?.alive ? [{ agent: hubs.mainAgent, box: hubs.main }] : []),
    ...hubs.satellites,
  ];
  const followed = follow.on
    ? (present.find((c) => c.agent.id === follow.agent) ??
      [...present].sort((a, b) => b.agent.lastActive - a.agent.lastActive)[0])
    : undefined;
  const followedLink = followed && links.find((l) => l.agent.id === followed.agent.id);
  const target = followedLink
    ? (anchorOf(followedLink.agent.target!.slice(2))?.box ?? boxes.get(followedLink.agent.target!))
    : undefined;
  const hubBox = followed?.box;
  const focus = target ?? hubBox;
  const pair = target && hubBox ? union(target, hubBox) : undefined;
  useEffect(() => {
    if (!focus) return;
    const zoom = Math.max(rf.getZoom(), FOLLOW_ZOOM);
    // The node and the chip of its agent together when they fit, else the node alone.
    const box = pair && pair.w * zoom <= width * (1 - 2 * FIT_PADDING) ? pair : focus;
    void rf.setCenter(box.x + box.w / 2, box.y + box.h / 2, {
      zoom,
      duration: reducedMotion() ? 0 : 300,
    });
    // Only a new place to look at moves the camera.
  }, [focus?.x, focus?.y, rf]);

  const toggleFollow = (agent?: string) =>
    setFollow((f) =>
      f.on && !agent
        ? { on: false, stopped: false }
        : { on: true, agent: agent ?? f.agent, stopped: false },
    );

  useShortcuts({
    'live.follow': () => toggleFollow(),
    'live.fit': () => {
      setFollow({ on: false, stopped: false });
      userMoved.current = false;
      fit();
    },
    'live.unfollow': () =>
      setFollow((f) => (f.on || f.stopped ? { on: false, stopped: false } : f)),
  });

  // ── Hover: import links and the diff preview ──────────────────────────────
  const [hovered, setHovered] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; at: DOMRect; diff?: DiffPreview } | null>(
    null,
  );
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hoverRef = useRef<string | null>(null);

  const context = useMemo<MapContextValue>(
    () => ({
      store,
      expand: (path) => {
        setExpanded((previous) => new Set(previous).add(path));
        setCollapsed((previous) => {
          if (!previous.has(path)) return previous;
          const next = new Set(previous);
          next.delete(path);
          return next;
        });
      },
      collapse: (path) => {
        // Folding a folder folds what was opened inside it too.
        setExpanded((previous) => {
          const next = new Set<string>();
          for (const dir of previous)
            if (dir !== path && !(path ? dir.startsWith(`${path}/`) : true)) next.add(dir);
          return next;
        });
        setCollapsed((previous) => new Set(previous).add(path));
      },
      hover: (path, element) => {
        clearTimeout(hoverTimer.current);
        hoverRef.current = path;
        setHovered(path);
        if (!path || !element) return setPreview(null);
        const diff = store.file(path)?.diff;
        if (!diff || !loadDiff) return setPreview(null);
        hoverTimer.current = setTimeout(() => {
          const rect = element.getBoundingClientRect();
          setPreview({ path, at: rect });
          void loadDiff(path).then(
            (result) => hoverRef.current === path && setPreview({ path, at: rect, diff: result }),
            () =>
              hoverRef.current === path &&
              setPreview({ path, at: rect, diff: { ok: false, message: 'Diff unavailable.' } }),
          );
        }, DIFF_DELAY_MS);
      },
      ...(openDiff ? { openDiff } : {}),
      ...(canInspect
        ? { inspectNode: (id: string, error?: boolean) => inspectNode.current?.(id, error) }
        : {}),
    }),
    [store, loadDiff, openDiff, canInspect],
  );
  useEffect(() => {
    if (!loadDiff) setPreview(null);
    return () => {
      clearTimeout(hoverTimer.current);
      hoverRef.current = null;
    };
  }, [loadDiff]);

  const hoverNode = useRef(context.hover);
  hoverNode.current = context.hover;
  const onNodeMouseEnter = useCallback<NodeMouseHandler>(
    (event, n) =>
      hoverNode.current(
        n.type === 'file' ? (n.data as { path: string }).path : null,
        event.currentTarget as HTMLElement,
      ),
    [],
  );
  const onNodeMouseLeave = useCallback<NodeMouseHandler>(() => hoverNode.current(null), []);
  const onMoveStart = useCallback<OnMoveStart>((event) => {
    if (!event) return;
    userMoved.current = true;
    setPreview(null);
    setFollow((f) => (f.on ? { on: false, agent: f.agent, stopped: true } : f));
  }, []);

  const importLinks = useMemo(() => {
    if (!hovered || !layout) return [];
    const from = layout.abs.get(`f:${hovered}`);
    if (!from) return [];
    return neighborsOf(index, hovered)
      .map((path) => layout.abs.get(`f:${path}`))
      .filter((box): box is Box => Boolean(box))
      .map((to) => {
        const x1 = from.x + from.w / 2;
        const y1 = from.y + from.h / 2;
        const x2 = to.x + to.w / 2;
        const y2 = to.y + to.h / 2;
        const bend = Math.max(24, Math.abs(y2 - y1) / 2);
        return `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 + bend} ${y2} ${x2} ${y2}`;
      });
  }, [hovered, layout, index]);

  // ── Semantic zoom: far away only folders and heat, near the names ─────────
  const zoomLevel = useStore((s) =>
    s.transform[2] < 0.45 ? 'far' : s.transform[2] < 0.8 ? 'mid' : 'near',
  );
  const zoomPercent = useStore((s) => Math.round(s.transform[2] * 100));
  const zoomStyle = { '--map-zoom': String(Math.max(0.05, zoomPercent / 100)) } as CSSProperties;

  const revision = useStoreRevision(store);
  const readout = useMemo(() => {
    void revision;
    let written = 0;
    let read = 0;
    let add = 0;
    let del = 0;
    for (const a of store.allFiles().values()) {
      if (a.writes) written++;
      else if (a.reads) read++;
      add += a.diff?.add ?? 0;
      del += a.diff?.del ?? 0;
    }
    return { written, read, add, del };
  }, [store, revision]);

  const alert =
    present.find((c) => c.agent.state === 'waiting') ??
    present.find((c) => c.agent.state === 'error');
  const otherAgents = present;
  const followName = (followed ?? otherAgents.at(0))?.agent.name ?? 'agent';
  const mainAgent = agents.find((agent) => agent.id === 'main');
  const configuration = mainAgent && configurationLabel(mainAgent);
  const groupPaths = useMemo(() => (layout?.groups ?? []).map((g) => g.group.path), [layout]);
  const anyOpen = (layout?.groups ?? []).some((g) => !g.group.collapsed);

  return (
    <MapContext.Provider value={context}>
      <div className="tb lmap-tb" role="toolbar" aria-label="Map">
        <span className="tool">
          <b>Live</b>
        </span>
        <button
          type="button"
          className="tool"
          aria-pressed={follow.on}
          disabled={!otherAgents.length}
          onClick={() => toggleFollow()}
          data-testid="map-follow"
        >
          <Icon name="follow" />
          Follow <b>{followName}</b>
          <Kbd>F</Kbd>
        </button>
        {otherAgents.length > 1 &&
          otherAgents.map((c) => (
            <button
              key={c.agent.id}
              type="button"
              className="tool"
              aria-pressed={follow.on && followed?.agent.id === c.agent.id}
              onClick={() => toggleFollow(c.agent.id)}
              title={`Follow ${c.agent.name}`}
            >
              <Sigil code={c.agent.code} agent={c.agent.kind} />
            </button>
          ))}
        <button
          type="button"
          className="tool"
          aria-pressed={showAll}
          onClick={() => setShowAll((v) => !v)}
          data-testid="map-show-all"
        >
          <Icon name="folder" />
          Whole project
        </button>
        <button
          type="button"
          className="tool"
          disabled={!groupPaths.length}
          onClick={() => {
            if (anyOpen) {
              setExpanded(new Set());
              setCollapsed(new Set(groupPaths));
            } else setCollapsed(new Set());
          }}
          data-testid="map-fold-all"
        >
          <Icon name={anyOpen ? 'min' : 'max'} />
          {anyOpen ? 'Fold all' : 'Unfold'}
        </button>
        <OrchestratorColorPicker />
        <span className="r">
          {aside}
          <button
            type="button"
            className="tool"
            onClick={() => {
              setFollow({ on: false, stopped: false });
              userMoved.current = false;
              fit();
            }}
            data-testid="map-fit"
          >
            <Icon name="fit" />
            Fit <span className="mono">{zoomPercent}%</span>
            <Kbd>0</Kbd>
          </button>
        </span>
      </div>
      {inspection && mainAgent && configuration && (
        <div
          className="lmap-config"
          role="group"
          aria-label={`${mainAgent.name} turn configuration`}
        >
          <span>{mainAgent.name}</span>
          <code title={configuration}>{configuration}</code>
        </div>
      )}
      <FileIconSprite />
      <div
        ref={wrapper}
        className="map lmap"
        data-zoom={zoomLevel}
        style={zoomStyle}
        data-testid="live-map"
        // Ready once the layout on screen is the one of the visible map, not a previous one.
        data-ready={layout?.key === visible.key}
        data-files={visible.files.size}
        // Above this many file nodes the map drops its decorative motion (orchestrator.css).
        data-dense={dense ? '' : undefined}
        tabIndex={-1}
      >
        <ReactFlow
          nodes={nodes}
          edges={NO_EDGES}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          onlyRenderVisibleElements
          minZoom={0.08}
          maxZoom={2}
          proOptions={PRO_OPTIONS}
          // Node events also give the nodes their pointer events (they are not selectable).
          onNodeMouseEnter={onNodeMouseEnter}
          onNodeMouseLeave={onNodeMouseLeave}
          onMoveStart={onMoveStart}
        >
          <ViewportPortal>
            <BranchLayer branches={branches} active={lit} dense={dense} />
            {/* The live links run under the nodes too: only their tips and trips sit on top. */}
            <svg className="lmap-branches lmap-live" aria-hidden="true">
              {links.map(({ agent, d }) => (
                <path
                  key={agent.id}
                  className={`lmap-link ${EDGE[agent.state] ?? 'e e-attach'}`}
                  d={d}
                />
              ))}
            </svg>
            <svg className="lmap-links" aria-hidden="true">
              {importLinks.map((d, i) => (
                <path key={i} className="e e-imp" d={d} />
              ))}
              <BranchTips branches={branches} dense={dense} />
              {links.map(({ agent, end }) => {
                const tip =
                  agent.state === 'writing' ? 'write' : agent.state === 'reading' ? 'read' : null;
                return (
                  tip && (
                    <circle
                      key={agent.id}
                      className={`e-end-${tip}`}
                      cx={end[0]}
                      cy={end[1]}
                      r={3.5}
                    />
                  )
                );
              })}
            </svg>
            {links.map(({ agent, points }) => {
              // One trip along the link per new target: reads flow to the agent, writes to the file.
              const moving = agent.state === 'reading' || agent.state === 'writing';
              return (
                <Trip
                  key={agent.id}
                  {...(moving ? { trip: agent.target!, reverse: agent.state === 'reading' } : {})}
                  state={agent.state}
                  points={points}
                />
              );
            })}
            {layout && (
              <OrchestratorHub
                {...(hubs.mainAgent ? { agent: hubs.mainAgent } : {})}
                box={hubs.main}
                selected={Boolean(
                  hubs.mainAgent && inspection?.selectedAgent === hubs.mainAgent.id,
                )}
                quiet={!showEmpty}
                {...(inspection ? { onInspect: inspection.inspectAgent } : {})}
              />
            )}
            <AnimatePresence>
              {hubs.satellites.map(({ agent, box }) => (
                <Satellite
                  key={agent.id}
                  agent={agent}
                  box={box}
                  selected={inspection?.selectedAgent === agent.id}
                  {...(inspection ? { onInspect: inspection.inspectAgent } : {})}
                />
              ))}
            </AnimatePresence>
          </ViewportPortal>
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
          <MiniMap
            className="lmap-mini"
            nodeComponent={MiniNode}
            pannable
            ariaLabel="Map overview"
          />
        </ReactFlow>

        {!layout && !failed && (
          <p className="loading-note lmap-note">
            <span className="prog run" />
            Laying out {index.byPath.size.toLocaleString('en-US')} files…
          </p>
        )}
        {failed && (
          <p className="lmap-note shell-error" role="alert">
            The map could not be laid out.
          </p>
        )}
        {follow.stopped && (
          <p className="lmap-pill" role="status">
            Following stopped · <Kbd>F</Kbd> to resume
          </p>
        )}
        {loadDiff && preview && <DiffPopover preview={preview} host={wrapper.current} />}

        <div className="legend" aria-label="Key">
          <span className="lk">Key</span>
          {LEGEND.map((state) => (
            <span key={state} className={`li s-${state}`}>
              <Glyph name={`s-${state}`} />
              {state}
            </span>
          ))}
        </div>
        <div className="readout" data-testid="map-readout">
          <span>
            <b>{readout.written}</b> edited
          </span>
          <span>
            <b>{readout.read}</b> read
          </span>
          <span>
            <b className="add">+{readout.add}</b> <b className="del">−{readout.del}</b>
          </span>
          <span>
            <b>{visible.files.size}</b> on map
          </span>
        </div>
        <p className="sr-only" aria-live="polite">
          {alert
            ? `${alert.agent.name} ${alert.agent.state === 'waiting' ? 'is waiting for you' : 'hit an error'}`
            : ''}
        </p>
      </div>
    </MapContext.Provider>
  );
}

function DiffPopover({
  preview,
  host,
}: {
  preview: { path: string; at: DOMRect; diff?: DiffPreview };
  host: HTMLElement | null;
}) {
  const origin = host?.getBoundingClientRect();
  if (!origin) return null;
  const left = Math.min(preview.at.left - origin.left, origin.width - 420);
  const below = preview.at.bottom - origin.top + 6;
  const lines = preview.diff?.ok
    ? preview.diff.text.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ )/.test(l))
    : [];
  return (
    <div
      className="lmap-diff"
      style={{ left: Math.max(8, left), top: below }}
      role="tooltip"
      data-testid="map-diff"
    >
      <div className="lmap-diff-h mono">{preview.path}</div>
      {!preview.diff && <p className="lmap-diff-m">Loading the diff…</p>}
      {preview.diff && !preview.diff.ok && <p className="lmap-diff-m">{preview.diff.message}</p>}
      {preview.diff?.ok && (
        <pre className="lmap-diff-b">
          {lines.slice(0, DIFF_LINES).map((line, i) => (
            <span
              key={i}
              className={
                line.startsWith('+')
                  ? 'add'
                  : line.startsWith('-')
                    ? 'del'
                    : line.startsWith('@@')
                      ? 'hunk'
                      : undefined
              }
            >
              {line || ' '}
              {'\n'}
            </span>
          ))}
          {(lines.length > DIFF_LINES || preview.diff.truncated) && <span className="hunk">…</span>}
        </pre>
      )}
    </div>
  );
}

export const LiveMap = memo(function LiveMap(props: LiveMapProps) {
  return (
    <ReactFlowProvider>
      <MapInner {...props} />
    </ReactFlowProvider>
  );
});

export type { MapLayout, MapStore };
