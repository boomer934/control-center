// The orchestrator of the Live map: the agent that works on the repository sits above the
// project, and a branch grows from it to every file it read or wrote. Its colour is the user's
// (`--orch`, Settings → appearance, or the swatch in the map toolbar); the branch of what it does
// right now takes the colour of the state, as every link of the map does.
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTheme } from '../theme/ThemeProvider';
import { ORCHESTRATOR_COLORS, type OrchestratorColor } from '../theme/theme';
import { Glyph } from '../ui/icons';
import { Sigil } from '../ui/primitives';
import { Spark } from '../ui/Spark';
import type { AgentPresence, MapState } from './activity';
import type { Box } from './layout';

export const HUB_W = 248;
export const HUB_H = 46;
/** Room between the orchestrator and the top of the map, where the branches fan out. */
export const HUB_GAP = 84;
export const SAT_W = 204;
export const SAT_H = 30;
const SAT_GAP = 14;

export type Point = [number, number];

/** Where the orchestrator and its subagents sit, in map coordinates (above the layout). */
export function placeHubs(
  layoutW: number,
  agents: readonly AgentPresence[],
): { main: Box; mainAgent?: AgentPresence; satellites: { agent: AgentPresence; box: Box }[] } {
  const main: Box = { x: layoutW / 2 - HUB_W / 2, y: -(HUB_GAP + HUB_H), w: HUB_W, h: HUB_H };
  const mainAgent = agents.find((a) => a.id === 'main') ?? agents.find((a) => a.kind === 'claude');
  const satellites = agents
    .filter((a) => a !== mainAgent && a.alive)
    .map((agent, i) => ({
      agent,
      box: {
        x: main.x + HUB_W + SAT_GAP + i * (SAT_W + SAT_GAP),
        y: main.y + (HUB_H - SAT_H) / 2,
        w: SAT_W,
        h: SAT_H,
      },
    }));
  return { main, ...(mainAgent ? { mainAgent } : {}), satellites };
}

/** Bottom centre of a hub: where its branches start. */
export const hubRoot = (box: Box): Point => [box.x + box.w / 2, box.y + box.h];

/** The end of a branch on its node: the top edge of a file, the left side of a command. */
export function branchEnd(from: Point, target: Box): { at: Point; side: 'top' | 'left' } {
  return target.x > from[0] + HUB_W / 2 && target.y < from[1] + HUB_GAP
    ? { at: [target.x, target.y + target.h / 2], side: 'left' }
    : { at: [target.x + target.w / 2, target.y], side: 'top' };
}

/** Control points of the cubic from a hub to a node: it leaves downward, lands square on the node. */
function controls(from: Point, to: Point, side: 'top' | 'left'): [Point, Point] {
  const [x0, y0] = from;
  const [x1, y1] = to;
  if (side === 'left') {
    const k = Math.max(40, Math.abs(x1 - x0) * 0.5);
    return [
      [x0, y0 + Math.max(24, (y1 - y0) * 0.6)],
      [x1 - k, y1],
    ];
  }
  const k = Math.max(28, (y1 - y0) * 0.55);
  return [
    [x0, y0 + k],
    [x1, y1 - k],
  ];
}

export function branchPath(from: Point, to: Point, side: 'top' | 'left'): string {
  const [c1, c2] = controls(from, to, side);
  return `M${from[0]} ${from[1]} C${c1[0]} ${c1[1]} ${c2[0]} ${c2[1]} ${to[0]} ${to[1]}`;
}

/** Points along the branch, for the dot that travels it (Trip in LiveMap.tsx). */
export function branchPoints(from: Point, to: Point, side: 'top' | 'left', steps = 18): Point[] {
  const [c1, c2] = controls(from, to, side);
  const out: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    out.push([
      a * from[0] + b * c1[0] + c * c2[0] + d * to[0],
      a * from[1] + b * c1[1] + c * c2[1] + d * to[1],
    ]);
  }
  return out;
}

export interface Branch {
  /** Node the branch lands on: the file, or the folded folder that holds it. */
  anchor: string;
  from: Point;
  to: Point;
  /** At least one file under the anchor was written (a read-only branch is thinner). */
  write: boolean;
  /** Files of the agent under the anchor. */
  files: number;
  /** The branch of a subagent (dashed). */
  sub: boolean;
}

/**
 * One branch per node an agent touched. A file hidden in a folded folder sends its branch to
 * that folder, so folding never hides where the agent has been.
 */
export function buildBranches(
  agents: readonly AgentPresence[],
  origins: ReadonlyMap<string, Box>,
  mainBox: Box,
  anchorOf: (path: string) => { id: string; box: Box } | undefined,
): Branch[] {
  const out = new Map<string, Branch>();
  for (const agent of agents) {
    const origin = origins.get(agent.id) ?? mainBox;
    const from = hubRoot(origin);
    const sub = origin !== mainBox;
    for (const file of agent.files) {
      const anchor = anchorOf(file.path);
      if (!anchor) continue;
      const key = `${sub ? agent.id : 'main'}>${anchor.id}`;
      const known = out.get(key);
      if (known) {
        known.files++;
        known.write ||= file.write;
        continue;
      }
      out.set(key, {
        anchor: key,
        from,
        to: [anchor.box.x + anchor.box.w / 2, anchor.box.y],
        write: file.write,
        files: 1,
        sub,
      });
    }
  }
  return [...out.values()];
}

// One memoized element per branch with plain props: an event re-renders only the branches it
// changed, not the hundreds already on the map.
const BranchPath = memo(function BranchPath({
  x0,
  y0,
  x1,
  y1,
  write,
  sub,
  lit,
}: {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  write: boolean;
  sub: boolean;
  lit: boolean;
}) {
  return (
    <path
      className={`br${write ? ' w' : ''}${sub ? ' sub' : ''}${lit ? ' lit' : ''}`}
      d={branchPath([x0, y0], [x1, y1], 'top')}
      pathLength={1}
    />
  );
});

const BranchTip = memo(function BranchTip({
  x,
  y,
  write,
}: {
  x: number;
  y: number;
  write: boolean;
}) {
  return <circle className={`br-tip${write ? ' w' : ''}`} cx={x} cy={y} r={write ? 2.75 : 2.25} />;
});

/** The quiet branches, drawn under the nodes: where the agents have been. */
export const BranchLayer = memo(function BranchLayer({
  branches,
  active,
  dense,
}: {
  branches: readonly Branch[];
  /** Anchors the agents work on now: their branch is drawn bright in the link layer instead. */
  active: ReadonlySet<string>;
  /**
   * A dense map draws its branches as one path per kind: hundreds of path elements cost the
   * compositor on every frame while events stream (the 60 fps budget of map.spec.ts).
   */
  dense?: boolean;
}) {
  if (dense) {
    const d = { r: '', w: '', s: '' };
    for (const b of branches) {
      if (active.has(b.anchor)) continue;
      d[b.sub ? 's' : b.write ? 'w' : 'r'] += branchPath(b.from, b.to, 'top');
    }
    return (
      <svg className="lmap-branches" aria-hidden="true">
        {d.r && <path className="br" d={d.r} />}
        {d.w && <path className="br w" d={d.w} />}
        {d.s && <path className="br sub" d={d.s} />}
      </svg>
    );
  }
  return (
    <svg className="lmap-branches" aria-hidden="true">
      {branches.map((b) => (
        <BranchPath
          key={b.anchor}
          x0={b.from[0]}
          y0={b.from[1]}
          x1={b.to[0]}
          y1={b.to[1]}
          write={b.write}
          sub={b.sub}
          lit={active.has(b.anchor)}
        />
      ))}
    </svg>
  );
});

/** Ends of the branches on their nodes: filled for a write, a ring for reads only. */
export const BranchTips = memo(function BranchTips({
  branches,
  dense,
}: {
  branches: readonly Branch[];
  /** No tips on a dense map: the node states already say what was read and written. */
  dense?: boolean;
}) {
  if (dense) return null;
  return branches.map((b) => <BranchTip key={b.anchor} x={b.to[0]} y={b.to[1]} write={b.write} />);
});

const WORKING: ReadonlySet<MapState> = new Set(['reading', 'writing', 'running']);

const base = (path?: string) => (path ? path.slice(path.lastIndexOf('/') + 1) : undefined);

/** What the orchestrator says it is doing: "reading cart.js", "waits for you", "thinking". */
function doing(agent: AgentPresence): string {
  const target = agent.target?.startsWith('f:') ? base(agent.target.slice(2)) : undefined;
  if (agent.state === 'waiting') return 'waits for you';
  if (agent.state === 'error') return target ? `failed on ${target}` : 'hit an error';
  if (target && (agent.state === 'reading' || agent.state === 'writing'))
    return `${agent.state} ${target}`;
  if (agent.state === 'running' && agent.label === 'delegating') return 'delegating';
  if (agent.state === 'running') return 'running a command';
  return agent.label;
}

interface HubProps {
  agent?: AgentPresence;
  box: Box;
  selected?: boolean;
  /** No session, but the terminals already found an error: skip the "no session yet" note. */
  quiet?: boolean;
  onInspect?(id: string): void;
}

/** The orchestrator: the agent working on the repository, above the project it touches. */
export const OrchestratorHub = memo(function OrchestratorHub({
  agent,
  box,
  selected,
  quiet,
  onInspect,
}: HubProps) {
  const reduce = useReducedMotion();
  const state: MapState = agent?.state ?? 'idle';
  const working = Boolean(agent?.alive) && (WORKING.has(state) || agent?.label === 'thinking');
  const files = agent?.files.length ?? 0;
  const written = agent?.files.filter((f) => f.write).length ?? 0;
  const line = agent
    ? doing(agent)
    : quiet
      ? 'start a task in Session'
      : 'no session yet · start a task in Session';
  const inspect =
    agent && onInspect
      ? {
          role: 'button',
          tabIndex: 0,
          'aria-label': `Inspect ${agent.name}`,
          'aria-pressed': Boolean(selected),
          onClick: () => onInspect(agent.id),
          onKeyDown: (event: KeyboardEvent) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            onInspect(agent.id);
          },
        }
      : {};
  return (
    <motion.div
      className={`orch s-${state}${agent ? '' : ' vacant'}${working ? ' working' : ''}${onInspect ? ' nodrag nopan' : ''}`}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      data-agent={agent?.code}
      data-state={state}
      {...(agent || quiet ? {} : { 'data-testid': 'map-empty' })}
      initial={reduce ? false : { opacity: 0, y: -10, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 380, damping: 30 }}
      {...inspect}
    >
      <span className="orch-mark">
        <Spark turning={working} />
      </span>
      <span className="orch-txt">
        <b>{agent?.name ?? 'Claude'}</b>
        <span className="orch-doing" aria-live="off">
          {state !== 'idle' && state !== 'done' && <Glyph name={`s-${state}`} />}
          {/* A new line rises in (CSS, keyed): no layout reads while events stream. */}
          <span key={line} className="ell orch-line">
            {line}
          </span>
        </span>
      </span>
      {agent && (
        <span className="orch-count" title={`${files} files touched, ${written} written`}>
          <b>{files}</b>
          <span>{files === 1 ? 'file' : 'files'}</span>
        </span>
      )}
    </motion.div>
  );
});

/** A subagent or local agent beside the orchestrator, while it runs. */
export const Satellite = memo(function Satellite({
  agent,
  box,
  selected,
  onInspect,
}: {
  agent: AgentPresence;
  box: Box;
  selected?: boolean;
  onInspect?(id: string): void;
}) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      className={`orch sat ag-${agent.kind} s-${agent.state}${onInspect ? ' nodrag nopan' : ''}`}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
      data-agent={agent.code}
      data-state={agent.state}
      initial={reduce ? false : { opacity: 0, x: -12 }}
      animate={{ opacity: 1, x: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, x: -12 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
      {...(onInspect && {
        role: 'button',
        tabIndex: 0,
        'aria-label': `Inspect ${agent.name}`,
        'aria-pressed': Boolean(selected),
        onClick: () => onInspect(agent.id),
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onInspect(agent.id);
        },
      })}
    >
      <Sigil code={agent.code} agent={agent.kind} />
      <span className="nmx ell">{agent.name}</span>
      <span className="st">
        <Glyph name={`s-${agent.state}`} />
        {agent.label}
      </span>
    </motion.div>
  );
});

const COLOR_NAME: Record<OrchestratorColor, string> = {
  violet: 'Violet',
  coral: 'Coral',
  mint: 'Mint',
  sky: 'Sky',
  rose: 'Rose',
  ivory: 'Ivory',
};

/** The swatch in the map toolbar: the colour of the orchestrator and its branches. */
export function OrchestratorColorPicker() {
  const { orchestrator, setOrchestrator } = useTheme();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const reduce = useReducedMotion();
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  return (
    <span
      className="orch-pick"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="tool"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
        title="Colour of the orchestrator and its branches"
      >
        <span className="swatch" style={{ background: `var(--orch-${orchestrator})` }} />
        Branches
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="orch-pop"
            role="radiogroup"
            aria-label="Branch colour"
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.97 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          >
            {ORCHESTRATOR_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                role="radio"
                aria-checked={color === orchestrator}
                aria-label={COLOR_NAME[color]}
                title={COLOR_NAME[color]}
                className="swatch-btn"
                style={{ color: `var(--orch-${color})` }}
                onClick={() => {
                  setOrchestrator(color);
                  setOpen(false);
                }}
              >
                <span className="swatch" />
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </span>
  );
}
