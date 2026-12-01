// Phase 5b: the map of the Live view, driven by the recorded fixtures in the map lab
// (#/map-lab, only in the E2E build). Behaviour, visual states in both themes, and the
// performance budget: 60 fps with 500 nodes on the map and 20 events per second.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

let app: ElectronApplication;
let page: Page;
let userDataDir: string;

test.beforeAll(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'cc-map-'));
  ({ app, page } = await launchApp({ userDataDir, env: { CC_E2E_MACHINE_SNAPSHOT: '1' } }));
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);
});

test.afterAll(async () => {
  await app?.close();
  rmSync(userDataDir, { recursive: true, force: true });
});

async function setTheme(name: 'dark' | 'light') {
  await page.keyboard.press('Control+K');
  await page.getByTestId('palette-input').fill(`Theme: ${name}`);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('status-theme-value')).toHaveText(name);
}

/** Opens a scene of the lab and waits until the map is laid out and fitted. */
async function scene(name: string, fixture?: string) {
  await page.evaluate(
    ({ name, fixture }) => {
      window.location.hash = `#/map-lab?${new URLSearchParams({ scene: name, ...(fixture && { fixture }) })}`;
    },
    { name, fixture },
  );
  await expect(page.getByTestId('map-lab')).toHaveAttribute('data-scene', name);
  await expect(page.getByTestId('live-map')).toHaveAttribute('data-ready', 'true');
  // Two frames: the layout lands, then React Flow places the nodes.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

const node = (path: string) => page.locator(`[data-node="${path}"]`);
const chip = (code: string) => page.locator(`.orch[data-agent="${code}"]`);

test.describe('map states from the fixtures', () => {
  test('a read lights the file up and the agent chip points at it', async () => {
    await scene('reading');
    await expect(node('src/cart.js')).toHaveAttribute('data-state', 'reading');
    await expect(chip('CL')).toHaveAttribute('data-state', 'reading');
    // Files the session never touched stay in their collapsed folder.
    await expect(node('scripts/release.js')).toHaveCount(0);
    await expect(page.locator('[data-folder="scripts"]')).toBeVisible();
  });

  test('an edit shows writing, and the finished edits keep their diff', async () => {
    await scene('writing');
    await expect(node('test/cart.test.js')).toHaveAttribute('data-state', 'writing');
    await expect(node('src/index.js')).toHaveAttribute('data-state', 'done');
    await expect(node('src/index.js')).toContainText('+1');
  });

  test('a failing test run is an error on its command node', async () => {
    await scene('error');
    await expect(page.locator('[data-temp="command"]')).toHaveAttribute('data-state', 'error');
  });

  test('a permission request makes the agent wait', async () => {
    await scene('waiting');
    await expect(chip('CL')).toHaveAttribute('data-state', 'waiting');
    await expect(page.locator('[data-temp="command"]')).toHaveAttribute('data-state', 'waiting');
  });

  test('a subagent has its own chip on the file it reads', async () => {
    await scene('subagent');
    await expect(chip('GE')).toHaveAttribute('data-state', 'reading');
    await expect(node('src/inventory.js')).toHaveAttribute('data-state', 'reading');
  });

  test('replays a fixture through the parent and child swimlanes and the scrubber', async () => {
    await scene('replay');
    const timeline = page.getByRole('region', { name: 'Session timeline' });
    const position = timeline.getByRole('slider', { name: 'Replay position' });
    const lane = timeline.getByRole('group', { name: 'general-purpose events' });
    await expect(timeline.getByRole('group', { name: 'Claude events' })).toBeVisible();
    await expect(chip('GE')).toHaveCount(0);

    const read = lane.getByRole('button', { name: 'Read · src/inventory.js', exact: true });
    await read.click();
    await expect(read).toHaveAttribute('aria-pressed', 'true');
    await expect(node('src/inventory.js')).toHaveAttribute('data-state', 'reading');
    await expect(chip('GE')).toHaveAttribute('data-state', 'reading');
    const at = Number(await position.inputValue());

    await position.fill(String(at + 1));
    await expect(position).toHaveValue(String(at + 1));
    await expect(node('src/inventory.js')).toHaveAttribute('data-state', 'reading');
    await position.press('Home');
    await expect(chip('GE')).toHaveCount(0);
    await expect(node('src/inventory.js')).toHaveAttribute('data-state', 'idle');
    await position.press('Space');
    await expect
      .poll(async () => Number(await position.inputValue()))
      .toBeGreaterThan(Number(await position.getAttribute('min')));
    await expect(timeline.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await position.press('Space');
    await expect(timeline.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  });

  test('answers the five Live questions during replay and synchronizes the inspector', async () => {
    await scene('replay', 'sessione-02');
    const timeline = page.getByRole('region', { name: 'Session timeline' });
    const agents = page.getByRole('region', { name: 'Agents', exact: true });
    const inspector = page.getByRole('region', { name: 'Event inspector' });
    const position = timeline.getByRole('slider', { name: 'Replay position' });
    const command = timeline.getByRole('button', {
      name: 'Bash · npm test 2>&1 | tail -40',
      exact: true,
    });
    await command.click();

    // What is the agent doing, and what local work is running at this point?
    await expect(agents.getByRole('button', { name: /Claude Running/ })).toBeVisible();
    await expect(agents.getByText('npm test 2>&1 | tail -40', { exact: true })).toBeInViewport();
    await expect(agents.getByText('Local commands', { exact: true }).locator('..')).toContainText(
      'npm test',
    );
    await expect(page.locator('[data-temp="command"][data-state="running"]')).toBeVisible();
    await expect(inspector.getByRole('heading', { name: /Bash · npm test/ })).toBeVisible();
    await inspector.getByRole('button', { name: 'JSON', exact: true }).click();
    const raw = inspector.getByRole('textbox', { name: 'Event JSON' });
    const event: unknown = JSON.parse(await raw.inputValue());
    expect(event).toMatchObject({
      type: 'tool.called',
      kind: 'shell',
      target: 'npm test 2>&1 | tail -40',
    });
    await inspector.getByRole('button', { name: 'Copy JSON' }).click();
    await expect(inspector.getByRole('status')).toHaveText('Copied');
    const clipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
    expect(JSON.parse(clipboard)).toEqual(event);

    // What is running on this machine? The fixed main-process inventory is live context.
    const machine = page.getByRole('region', { name: 'Machine now' });
    await expect(machine.getByText('4 containers running')).toBeInViewport();
    await expect(machine.getByText('3 ports listening · 1 on all interfaces')).toBeInViewport();
    await expect(machine.getByText('9 / 16 GiB VRAM')).toBeInViewport();
    await expect(machine.getByText('qwen-coder:7b in VRAM')).toBeInViewport();

    // Did something go wrong?
    await timeline
      .getByRole('button', { name: /^Tool failed/ })
      .first()
      .click();
    await expect(agents.getByText(/^Last error/)).toBeVisible();
    await expect(inspector.getByRole('heading', { name: /^Tool failed/ })).toBeVisible();

    // Which files changed, and how much usage was recorded?
    await position.press('End');
    await expect(agents.getByText('1 read · 1 changed')).toBeVisible();
    const edited = page.getByRole('button', { name: /^src\/cart\.js, done, inspect activity$/ });
    await expect(edited).toContainText('+1');
    await edited.press('Enter');
    await expect(timeline.getByRole('button', { name: 'Edit · src/cart.js' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(inspector.getByRole('heading', { name: 'Edit · src/cart.js' })).toBeVisible();
    await expect(inspector.getByText('+1 / −2', { exact: true })).toBeVisible();
    await expect(agents.getByText('241,157 tokens · 240,524 cached')).toBeInViewport();
    await expect(agents.getByText('No local tokens recorded')).toBeInViewport();

    await position.press('Home');
    await expect(agents.getByText('0 read · 0 changed')).toBeVisible();
    await expect(inspector.getByText('Select an event, agent, or active map node.')).toBeVisible();
    await expect(agents.getByText(/^Last error/)).toHaveCount(0);
    await expect(machine.getByText('4 containers running')).toBeInViewport();
  });

  test('a collapsed folder opens on click', async () => {
    await scene('reading');
    await page.locator('[data-folder="docs"]').click();
    await expect(node('docs/api.md')).toBeVisible();
  });

  test('hovering an edited file previews its diff', async () => {
    await scene('done');
    await node('src/cart.js').hover();
    await expect(page.getByTestId('map-diff')).toContainText('return Math.round');
    await page.mouse.move(0, 0);
    await expect(page.getByTestId('map-diff')).toHaveCount(0);
  });

  test('F follows the agent, moving the map stops it, Esc clears the notice', async () => {
    await scene('writing');
    const map = page.getByTestId('live-map');
    await map.click({ position: { x: 8, y: 8 } });
    await page.keyboard.press('f');
    await expect(page.getByTestId('map-follow')).toHaveAttribute('aria-pressed', 'true');
    const box = (await map.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 200);
    await expect(page.getByText('Following stopped')).toBeVisible();
    await expect(page.getByTestId('map-follow')).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('Escape');
    await expect(page.getByText('Following stopped')).toHaveCount(0);
  });
});

test.describe('map (visual)', () => {
  const scenes = ['empty', 'reading', 'writing', 'error', 'waiting', 'subagent', 'done'] as const;
  for (const mode of ['dark', 'light'] as const) {
    test(`every state looks as designed in the ${mode} theme`, async () => {
      await setTheme(mode);
      for (const name of scenes) {
        await scene(name);
        await page.mouse.move(0, 0);
        await expect
          .soft(page.getByTestId('live-map'))
          .toHaveScreenshot(`map-${name}-${mode}.png`, { animations: 'disabled', caret: 'hide' });
      }
      await setTheme('dark');
    });
  }
});

test.describe('map overlays and file details', () => {
  test('puts the minimap at the lower right above the legend', async () => {
    await scene('reading');
    const map = page.getByTestId('live-map');
    const minimap = await map.getByRole('img', { name: 'Map overview' }).boundingBox();
    const legend = await map.locator('.legend').boundingBox();
    const canvas = await map.boundingBox();
    expect(minimap).not.toBeNull();
    expect(legend).not.toBeNull();
    expect(canvas).not.toBeNull();
    expect(minimap!.x + minimap!.width).toBeGreaterThan(canvas!.x + canvas!.width - 20);
    expect(minimap!.y + minimap!.height).toBeLessThan(legend!.y);
    expect(minimap!.y).toBeGreaterThan(canvas!.y + canvas!.height / 2);
  });

  test('refits above the overlays when only the canvas height shrinks', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await scene('writing');
    const map = page.getByTestId('live-map');
    const viewport = map.locator('.react-flow__viewport');
    const transform = () => viewport.evaluate((el) => el.style.transform);
    const before = await transform();
    try {
      await page.setViewportSize({ width: 1280, height: 480 });
      await expect.poll(transform).not.toBe(before);

      for (const canvasHeight of [300, 260, 220]) {
        // Set the canvas height directly so shell layout does not decide the test dimensions.
        const narrow = canvasHeight === 220;
        await map.evaluate(
          (el, { height, narrow }) => {
            el.style.setProperty('flex', `0 0 ${height}px`);
            if (narrow) el.style.setProperty('max-width', '580px');
          },
          { height: canvasHeight, narrow },
        );
        await expect
          .poll(() =>
            map.evaluate((el, narrow) => {
              const canvas = el.getBoundingClientRect();
              const overlays = el.querySelector('.lmap-overlays')!.getBoundingClientRect();
              const overview = el.querySelector('.lmap-mini')!.getBoundingClientRect();
              const legend = el.querySelector('.legend')!.getBoundingClientRect();
              const folders = [...el.querySelectorAll('.react-flow__node-ctr')];
              return {
                height: canvas.height,
                graphHasRoom: overlays.top - canvas.top >= canvas.height * (narrow ? 0.5 : 2 / 3),
                overviewAbove: overview.height > 0 && overview.bottom <= legend.top,
                overviewBeside: overview.bottom > legend.top && overview.left >= legend.right,
                foldersFit:
                  folders.length > 0 &&
                  folders.every((folder) => {
                    const box = folder.getBoundingClientRect();
                    return box.top >= canvas.top && box.bottom <= overlays.top;
                  }),
              };
            }, narrow),
          )
          .toEqual({
            height: canvasHeight,
            graphHasRoom: true,
            overviewAbove: narrow,
            overviewBeside: !narrow,
            foldersFit: true,
          });
      }
    } finally {
      await map.evaluate((el) => {
        el.style.removeProperty('flex');
        el.style.removeProperty('max-width');
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });

  test('uses the error glyph to leave room for the name in a narrow file node', async () => {
    await scene('file-errors');
    const narrow = node('docs/api.md');
    const wide = node('test/cart.test.js');
    await expect(narrow.locator('.nm')).toBeVisible();
    await expect(narrow.locator('.lmap-error-note')).toBeHidden();
    await expect(narrow.locator('.stg')).toBeVisible();
    await expect(narrow).toHaveAttribute('title', 'docs/api.md · error · L2 TypeError');
    await expect(wide.locator('.lmap-error-note')).toBeVisible();
    await expect(wide).toHaveAttribute('title', 'test/cart.test.js · error · L2 TypeError');

    await scene('error');
    await expect(wide.locator('.lmap-error-note')).toHaveText('L10 AssertionError');
    await expect
      .poll(() =>
        wide.evaluate((file) => {
          const { right } = file.querySelector('.stg')!.getBoundingClientRect();
          return right <= file.getBoundingClientRect().right;
        }),
      )
      .toBe(true);
  });
});

/** A frame longer than this missed at least one refresh at 60 Hz. */
const LONG_FRAME_MS = 25;
/** Share of the main thread the map may take while the events stream. */
const MAIN_THREAD_BUDGET = 0.5;

test.describe('map performance', () => {
  // What the test asserts, and why (PROBLEMI_NOTI, 2026-11-26): the frame intervals of the
  // Windows runner (no GPU, frames paced by the 15.6 ms system timer) are too coarse to tell a
  // map that keeps up from one that barely does: before the map render fix and after it both
  // gave a p95 of 31.2 ms there. The work of the renderer's main thread is what the map costs:
  // it is measured with the DevTools protocol, and the map may use at most half of it while 20
  // events per second arrive, so every frame keeps room for the rest of the app. The frames are
  // still counted (fps) and logged, with the share of long frames.
  test('keeps the map responsive with 500 nodes and 20 events/s across two sessions', async () => {
    await scene('bench');
    await expect(page.getByTestId('live-map')).toHaveAttribute('data-files', '500');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    /** Time the renderer's main thread spent running tasks so far, in ms. */
    const mainThread = async () => {
      const { metrics } = await cdp.send('Performance.getMetrics');
      return metrics.find((m) => m.name === 'TaskDuration')!.value * 1000;
    };
    const measure = async (running: boolean, ms: number) => {
      await page.evaluate((on) => {
        (window as unknown as { __mapBench: (on: boolean) => void }).__mapBench(on);
      }, running);
      // Let the stream settle, then count frames and main-thread time over the same window.
      await page.waitForTimeout(1000);
      const busyBefore = await mainThread();
      const frames = await page.evaluate(
        (ms) =>
          new Promise<number[]>((done) => {
            const out: number[] = [];
            const start = performance.now();
            let last = start;
            const tick = (now: number) => {
              out.push(now - last);
              last = now;
              if (now - start < ms) requestAnimationFrame(tick);
              else done(out);
            };
            requestAnimationFrame(tick);
          }),
        ms,
      );
      const busyMs = (await mainThread()) - busyBefore;
      const nodes = await page.evaluate(() => {
        (window as unknown as { __mapBench: (on: boolean) => void }).__mapBench(false);
        return document.querySelectorAll('.react-flow__node').length;
      });
      const total = frames.reduce((a, b) => a + b, 0);
      const sorted = [...frames].sort((a, b) => a - b);
      return {
        fps: (frames.length / total) * 1000,
        p95: sorted[Math.floor(sorted.length * 0.95)]!,
        longest: sorted.at(-1)!,
        longShare: frames.filter((f) => f > LONG_FRAME_MS).length / frames.length,
        mainShare: busyMs / total,
        nodes,
      };
    };
    const idle = await measure(false, 3000);
    const busy = await measure(true, 5000);
    await page.evaluate(() => {
      (window as unknown as { __mapBench: (on: boolean) => void }).__mapBench(true);
    });
    const codex = page.getByRole('button', { name: 'Codex', exact: true });
    await codex.click();
    await expect(codex).toHaveAttribute('aria-current', 'true');
    await page.getByRole('slider', { name: 'Replay position' }).press('ArrowLeft');
    await page.getByRole('button', { name: 'Back to live' }).click();
    await page.evaluate(() => {
      (window as unknown as { __mapBench: (on: boolean) => void }).__mapBench(false);
    });
    await cdp.detach();
    const describe = (r: typeof busy) =>
      `${r.fps.toFixed(1)} fps, p95 ${r.p95.toFixed(1)} ms, longest ${r.longest.toFixed(1)} ms, ` +
      `${(r.longShare * 100).toFixed(1)}% frames > ${LONG_FRAME_MS} ms, ` +
      `main thread ${(r.mainShare * 100).toFixed(1)}% busy`;
    test.info().annotations.push({
      type: 'performance',
      description: `events: ${describe(busy)}, ${busy.nodes} nodes rendered; idle: ${describe(idle)}`,
    });
    console.log(`map performance: events: ${describe(busy)}; idle: ${describe(idle)}`);
    expect(busy.nodes).toBeGreaterThanOrEqual(500);
    expect(busy.fps).toBeGreaterThanOrEqual(55);
    expect(busy.mainShare).toBeLessThanOrEqual(MAIN_THREAD_BUDGET);
  });
});
