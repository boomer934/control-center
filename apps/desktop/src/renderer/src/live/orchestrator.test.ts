import { describe, expect, it } from 'vitest';
import type { AgentPresence } from './activity';
import { fileKind } from './fileIcons';
import type { Box } from './layout';
import { branchEnd, branchPoints, buildBranches, HUB_GAP, HUB_H, placeHubs } from './orchestrator';

const agent = (id: string, files: AgentPresence['files'], extra: Partial<AgentPresence> = {}) =>
  ({
    id,
    name: id === 'main' ? 'Claude' : 'Explore',
    code: id === 'main' ? 'CL' : 'EX',
    kind: id === 'main' ? 'claude' : 'sub',
    state: 'idle',
    label: 'thinking',
    alive: true,
    calls: files.length,
    lastActive: 0,
    files,
    ...extra,
  }) as AgentPresence;

describe('fileKind', () => {
  it('reads the kind from the extension, then from known names', () => {
    expect(fileKind('src/cart.ts')).toBe('ts');
    expect(fileKind('Cart.tsx')).toBe('react');
    expect(fileKind('docs/guide.md')).toBe('md');
    expect(fileKind('pnpm-lock.yaml')).toBe('lock');
    expect(fileKind('vite.config.ts')).toBe('config');
    expect(fileKind('.env.local')).toBe('config');
    expect(fileKind('Dockerfile')).toBe('config');
    expect(fileKind('LICENSE')).toBe('md');
    expect(fileKind('notes')).toBe('file');
  });
});

describe('the orchestrator', () => {
  it('sits centred above the map, its running subagents beside it', () => {
    const hubs = placeHubs(1000, [
      agent('main', []),
      agent('sub:1', []),
      agent('sub:2', [], { alive: false }),
    ]);
    expect(hubs.main.x + hubs.main.w / 2).toBe(500);
    expect(hubs.main.y).toBe(-(HUB_GAP + HUB_H));
    expect(hubs.mainAgent?.id).toBe('main');
    expect(hubs.satellites.map((s) => s.agent.id)).toEqual(['sub:1']);
    expect(hubs.satellites[0]!.box.x).toBeGreaterThan(hubs.main.x + hubs.main.w);
  });

  it('grows one branch per touched node, and a hidden file sends it to its folder', () => {
    const boxes = new Map<string, Box>([
      ['f:src/a.ts', { x: 0, y: 40, w: 100, h: 20 }],
      ['d:src/ui', { x: 120, y: 40, w: 100, h: 20 }],
    ]);
    const anchorOf = (path: string) => {
      for (const id of [`f:${path}`, `d:${path.slice(0, path.lastIndexOf('/'))}`]) {
        const box = boxes.get(id);
        if (box) return { id, box };
      }
      return undefined;
    };
    const hubs = placeHubs(400, []);
    const branches = buildBranches(
      [
        agent('main', [
          { path: 'src/a.ts', write: false },
          { path: 'src/ui/x.tsx', write: false },
          { path: 'src/ui/y.tsx', write: true },
          { path: 'gone.ts', write: true },
        ]),
      ],
      new Map(),
      hubs.main,
      anchorOf,
    );
    expect(branches.map((b) => [b.anchor, b.files, b.write])).toEqual([
      ['main>f:src/a.ts', 1, false],
      ['main>d:src/ui', 2, true],
    ]);
    expect(branches[0]!.to).toEqual([50, 40]);
  });

  it('lands on the top of a file and on the left side of a command beside the map', () => {
    const from: [number, number] = [200, -40];
    expect(branchEnd(from, { x: 0, y: 100, w: 100, h: 20 })).toEqual({
      at: [50, 100],
      side: 'top',
    });
    expect(branchEnd(from, { x: 900, y: 16, w: 240, h: 20 })).toEqual({
      at: [900, 26],
      side: 'left',
    });
    const points = branchPoints(from, [50, 100], 'top', 4);
    expect(points[0]).toEqual(from);
    expect(points.at(-1)).toEqual([50, 100]);
  });
});
