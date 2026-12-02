// Phase 6.0 (ADR 0024): the Docker channels against a simulated Engine on a named pipe. The E2E
// build reads the pipe name from CC_E2E_DOCKER_PIPE and answers the native confirmation from
// CC_E2E_CONFIRM; other builds always use the real `docker_engine` pipe and the real dialog.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import type { DockerLogsUpdate } from '@control-center/ipc-contract';
import {
  FAKE_CONTAINERS,
  FAKE_WEB_ID,
  fakeDockerPath,
  logFrame,
  startFakeDocker,
  timestampedLogs,
} from '../../src/main/infra/fake-docker';
import { launchApp } from '../launch';

test.skip(process.platform !== 'win32', 'the Docker channels use a Windows named pipe');

async function withApp(
  env: Record<string, string>,
  run: (page: Page, pid: number) => Promise<void>,
  options: { allowContainerActions?: boolean } = {},
): Promise<void> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'cc-infra-e2e-'));
  // a value saved by an earlier run, as Settings › Infra writes it
  if (options.allowContainerActions)
    await writeFile(
      join(userDataDir, 'infra-settings.json'),
      `${JSON.stringify({ v: 1, allowContainerActions: true })}
`,
    );
  const { app, page } = await launchApp({ userDataDir, env });
  try {
    // the main process, which owns the native dialogs (not the launcher Playwright started)
    await run(page, await app.evaluate(() => process.pid));
  } finally {
    await app.close();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

test('lists containers, keeps actions off until Settings › Infra allows them, then confirms', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, FAKE_CONTAINERS);
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name, CC_E2E_CONFIRM: 'accept' }, async (page) => {
      const list = await page.evaluate(() => window.api.infra.dockerContainers());
      expect(list).toMatchObject({
        status: 'ok',
        containers: [
          { id: FAKE_WEB_ID, name: 'shop-web-1', state: 'running', composeProject: 'shop' },
          { name: 'shop-db-1', state: 'exited' },
        ],
      });

      const stop = { id: FAKE_WEB_ID, action: 'stop' } as const;
      await expect(page.evaluate((r) => window.api.infra.dockerAction(r), stop)).resolves.toBe(
        'disabled',
      );
      expect(docker.requests.filter((r) => r.method === 'POST')).toEqual([]);

      await page.evaluate(() => (location.hash = '#/settings'));
      const toggle = page.getByRole('switch', { name: 'Allow container actions' });
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', 'true');
      await expect(page.evaluate(() => window.api.infra.getSettings())).resolves.toEqual({
        allowContainerActions: true,
      });

      const changed = page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const stop = window.api.infra.onChanged(({ revision }) => {
              stop();
              resolve(revision);
            });
          }),
      );
      await expect(page.evaluate((r) => window.api.infra.dockerAction(r), stop)).resolves.toBe(
        'done',
      );
      await expect(changed).resolves.toBeGreaterThan(0);
      expect(docker.requests.filter((r) => r.method === 'POST')).toEqual([
        { method: 'POST', url: `/containers/${FAKE_WEB_ID}/stop?t=10` },
      ]);
    });
  } finally {
    await docker.close();
  }
});

test('the renderer cannot turn container actions on without a yes in the native dialog', async () => {
  await withApp({ CC_E2E_CONFIRM: 'cancel' }, async (page) => {
    await expect(
      page.evaluate(() => window.api.infra.setSettings({ allowContainerActions: true })),
    ).resolves.toBe(false);
    await expect(page.evaluate(() => window.api.infra.getSettings())).resolves.toEqual({
      allowContainerActions: false,
    });
  });
});

test('a refused confirmation runs nothing', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, FAKE_CONTAINERS);
  try {
    await withApp(
      { CC_E2E_DOCKER_PIPE: name, CC_E2E_CONFIRM: 'cancel' },
      async (page) => {
        await expect(
          page.evaluate(
            (id) => window.api.infra.dockerAction({ id, action: 'restart' }),
            FAKE_WEB_ID,
          ),
        ).resolves.toBe('cancelled');
        expect(docker.requests.filter((r) => r.method === 'POST')).toEqual([]);
      },
      { allowContainerActions: true },
    );
  } finally {
    await docker.close();
  }
});

/**
 * Presses Enter in the native dialog titled `title` that belongs to the app process `pid`, as a
 * user who confirms by reflex. The window is looked up by process and exact title, and Enter is
 * posted to the control that has the keyboard focus inside that dialog's own thread: no global
 * input (SendKeys) and no dependence on the foreground window, so the key cannot land in another
 * app even if the focus moves meanwhile. A dialog that never shows up, or that has no focused
 * control of its own, fails the test instead of passing it. Windows only.
 */
async function pressEnterInDialog(pid: number, title: string): Promise<void> {
  const source = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CcDialog {
  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo {
    public int cbSize; public uint flags; public IntPtr hwndActive, hwndFocus, hwndCapture,
      hwndMenuOwner, hwndMoveSize, hwndCaret; public Rect rcCaret;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
  /** Posts Enter to the focused control of the dialog; false if the focus is not inside it. */
  public static bool PostEnter(IntPtr dialog) {
    uint pid; uint thread = GetWindowThreadProcessId(dialog, out pid);
    var info = new GuiThreadInfo(); info.cbSize = Marshal.SizeOf(info);
    if (!GetGUIThreadInfo(thread, ref info)) return false;
    var target = info.hwndFocus;
    if (target != dialog && !IsChild(dialog, target)) return false;
    // VK_RETURN, scan code 0x1C; key up with the previous-state and transition bits set
    PostMessage(target, 0x0100, (IntPtr)0x0D, (IntPtr)0x001C0001);
    PostMessage(target, 0x0101, (IntPtr)0x0D, unchecked((IntPtr)(int)0xC01C0001));
    return true;
  }
  public static IntPtr Find(uint pid, string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      uint owner; GetWindowThreadProcessId(hwnd, out owner);
      if (owner != pid || !IsWindowVisible(hwnd)) return true;
      var text = new StringBuilder(256); GetWindowText(hwnd, text, 256);
      if (text.ToString() != title) return true;
      found = hwnd; return false;
    }, IntPtr.Zero);
    return found;
  }
  public static string Owners(string title) {
    var owners = new StringBuilder();
    EnumWindows((hwnd, _) => {
      var text = new StringBuilder(256); GetWindowText(hwnd, text, 256);
      if (text.ToString() != title) return true;
      uint owner; GetWindowThreadProcessId(hwnd, out owner);
      owners.Append(owner).Append(IsWindowVisible(hwnd) ? " " : "(hidden) ");
      return true;
    }, IntPtr.Zero);
    return owners.ToString();
  }
}`;
  // a file, not -Command: quotes inside the C# source do not survive the command line
  const script = `param([uint32]$AppPid, [string]$Title)
Add-Type -TypeDefinition @'
${source}
'@
for ($i = 0; $i -lt 50; $i++) {
  $hwnd = [CcDialog]::Find($AppPid, $Title)
  if ($hwnd -ne [IntPtr]::Zero) {
    # the dialog may not have focused its default button yet: give it a few tries
    for ($j = 0; $j -lt 20; $j++) {
      if ([CcDialog]::PostEnter($hwnd)) { exit 0 }
      Start-Sleep -Milliseconds 100
    }
    exit 2
  }
  Start-Sleep -Milliseconds 100
}
Write-Output ("no dialog of process $AppPid; windows with this title belong to: " + [CcDialog]::Owners($Title))
exit 1
`;
  const dir = await mkdtemp(join(tmpdir(), 'cc-e2e-dialog-'));
  const file = join(dir, 'press-enter.ps1');
  try {
    await writeFile(file, script);
    await promisify(execFile)('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      file,
      String(pid),
      title,
    ]).catch((error: { stdout?: string; code?: number }) => {
      throw new Error(`pressEnterInDialog exit ${error.code}: ${error.stdout?.trim() ?? ''}`);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('Enter on the real confirmation dialog cancels the action', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, FAKE_CONTAINERS);
  try {
    // no CC_E2E_CONFIRM: the main process shows the real native dialog
    await withApp(
      { CC_E2E_DOCKER_PIPE: name },
      async (page, pid) => {
        const [result] = await Promise.all([
          page.evaluate(
            (id) => window.api.infra.dockerAction({ id, action: 'restart' }),
            FAKE_WEB_ID,
          ),
          pressEnterInDialog(pid, 'Restart container'),
        ]);
        expect(result).toBe('cancelled');
        expect(docker.requests.filter((r) => r.method === 'POST')).toEqual([]);
      },
      { allowContainerActions: true },
    );
  } finally {
    await docker.close();
  }
});

test('Enter on the real dialog to allow container actions keeps them off', async () => {
  await withApp({}, async (page, pid) => {
    const [saved] = await Promise.all([
      page.evaluate(() => window.api.infra.setSettings({ allowContainerActions: true })),
      pressEnterInDialog(pid, 'Allow container actions'),
    ]);
    expect(saved).toBe(false);
    await expect(page.evaluate(() => window.api.infra.getSettings())).resolves.toEqual({
      allowContainerActions: false,
    });
  });
});

test('streams a container log to the window that subscribed', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, FAKE_CONTAINERS, {
    initialLogs: logFrame('stdout', 'listening on :3000\n'),
  });
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name }, async (page) => {
      await page.evaluate(() => {
        const updates: DockerLogsUpdate[] = [];
        (window as unknown as { __logs: DockerLogsUpdate[] }).__logs = updates;
        window.api.infra.onDockerLogs((update) => updates.push(update));
      });
      const result = await page.evaluate(
        (id) => window.api.infra.dockerLogsSubscribe({ id }),
        FAKE_WEB_ID,
      );
      expect(result).toHaveProperty('subscription');
      await expect.poll(() => docker.openLogStreams(FAKE_WEB_ID)).toBe(1);
      docker.writeLogs(FAKE_WEB_ID, logFrame('stderr', 'Error: \u001b[31mdb down\u001b[0m\n'));
      const lines = () =>
        page.evaluate(() =>
          (window as unknown as { __logs: DockerLogsUpdate[] }).__logs.flatMap((u) => u.lines),
        );
      await expect.poll(lines).toEqual([
        { stream: 'stdout', text: 'listening on :3000' },
        { stream: 'stderr', text: 'Error: db down' },
      ]);
      const subscription = (result as { subscription: string }).subscription;
      await expect(
        page.evaluate(
          (s) => window.api.infra.dockerLogsUnsubscribe({ subscription: s }),
          subscription,
        ),
      ).resolves.toBe(true);
      await expect.poll(() => docker.openLogStreams(FAKE_WEB_ID)).toBe(0);
    });
  } finally {
    await docker.close();
  }
});

test('shows Docker as unavailable when no Engine answers', async () => {
  const { name } = fakeDockerPath();
  await withApp({ CC_E2E_DOCKER_PIPE: name }, async (page) => {
    await page.evaluate(() => (location.hash = '#/infra'));
    await expect(page.getByText('Docker is unavailable. Start Docker Desktop')).toBeVisible();
    await expect(page.evaluate(() => window.api.infra.dockerContainers())).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(
      page.evaluate((id) => window.api.infra.dockerLogsSubscribe({ id }), FAKE_WEB_ID),
    ).resolves.toBe('unavailable');
  });
});

test('shows an empty Docker panel and refreshes running metrics only on the Infra view', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, []);
  const statsRequests = () =>
    docker.requests.filter(({ url }) => url.endsWith('/stats?stream=false'));
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name }, async (page) => {
      await page.evaluate(() => (location.hash = '#/infra'));
      await expect(page.getByText('There are no containers.')).toBeVisible();
      expect(statsRequests()).toEqual([]);
      docker.setContainers(FAKE_CONTAINERS);
      const web = page.getByRole('row', { name: /shop-web-1/ });
      await expect(web.getByText('20.00%')).toBeVisible({ timeout: 8_000 });
      await expect(web.getByText('64.0 MiB')).toBeVisible();
      await expect(
        page.getByRole('row', { name: /shop-db-1/ }).getByText('exited', { exact: true }),
      ).toBeVisible();
      await expect.poll(() => statsRequests().length, { timeout: 8_000 }).toBeGreaterThan(1);
      expect(
        statsRequests().every(({ url }) => url === `/containers/${FAKE_WEB_ID}/stats?stream=false`),
      ).toBe(true);
      await page.evaluate(() => (location.hash = '#/settings'));
      await expect(page.getByRole('switch', { name: 'Allow container actions' })).toBeVisible();
      const requestsBefore = statsRequests().length;
      // Wait through a complete polling interval and ensure the unmounted view never samples.
      await new Promise((resolve) => setTimeout(resolve, 5_200));
      expect(statsRequests()).toHaveLength(requestsBefore);
    });
  } finally {
    await docker.close();
  }
});

test('opens Docker logs, sends detected errors to the console and closes the stream', async () => {
  const { name, path } = fakeDockerPath();
  const history = 'Error: Historical Docker failure';
  const docker = await startFakeDocker(path, FAKE_CONTAINERS, {
    initialLogs: logFrame(
      'stderr',
      timestampedLogs(`${history}\n    at listen (/srv/app.js:10:2)\n`, Date.now() - 60_000),
    ),
  });
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name }, async (page) => {
      await page.evaluate(() => (location.hash = '#/infra'));
      const logButton = page.getByRole('button', { name: 'Logs for shop-web-1' });
      await logButton.click();
      await expect.poll(() => docker.openLogStreams(FAKE_WEB_ID)).toBe(1);
      await expect(page.getByLabel('Log output for shop-web-1')).toContainText(history);
      const problem = 'Error: Docker panel scanner smoke';
      docker.writeLogs(
        FAKE_WEB_ID,
        logFrame('stderr', timestampedLogs(`${problem}\n    at listen (/srv/app.js:10:2)\n`)),
      );
      await expect(page.getByLabel('Log output for shop-web-1')).toContainText(problem);
      await page.getByRole('button', { name: 'Close logs' }).click();
      await expect(logButton).toBeFocused();
      await expect.poll(() => docker.openLogStreams(FAKE_WEB_ID)).toBe(0);
      await expect
        .poll(() => page.evaluate(() => window.api.errors.list()))
        .toMatchObject({
          groups: [
            expect.objectContaining({
              source: `docker:shop-web-1 (${FAKE_WEB_ID.slice(0, 12)})`,
              message: problem,
              count: 1,
            }),
          ],
        });

      await logButton.click();
      await expect(page.getByLabel('Log output for shop-web-1')).toContainText(history);
      await page.getByRole('button', { name: 'Close logs' }).focus();
      docker.setContainers([]);
      await expect(page.getByRole('heading', { name: 'Docker' })).toBeFocused({ timeout: 8_000 });
      await expect.poll(() => docker.openLogStreams(FAKE_WEB_ID)).toBe(0);
      docker.setContainers(FAKE_CONTAINERS);
      await expect(logButton).toHaveAttribute('aria-expanded', 'false', { timeout: 8_000 });
      expect(docker.openLogStreams(FAKE_WEB_ID)).toBe(0);
    });
  } finally {
    await docker.close();
  }
});

test('waits between stats cycles after a slow batch', async () => {
  const { name, path } = fakeDockerPath();
  const containers = Array.from({ length: 12 }, (_, index) => ({
    ...FAKE_CONTAINERS[0]!,
    Id: index.toString(16).padStart(64, '0'),
    Names: [`/slow-container-${index}`],
  }));
  const docker = await startFakeDocker(path, containers, { statsDelayMs: 1_850 });
  const listRequests = () => docker.requests.filter(({ url }) => url === '/containers/json?all=1');
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name }, async (page) => {
      await page.evaluate(() => (location.hash = '#/infra'));
      const last = page.getByRole('row', { name: /slow-container-11/ });
      await expect(last.getByText('20.00%')).toBeVisible({ timeout: 10_000 });
      expect(listRequests()).toHaveLength(1);
      await expect.poll(() => listRequests().length, { timeout: 8_000 }).toBe(2);
    });
  } finally {
    await docker.close();
  }
});

test('runs start, restart and stop from the panel only after enabling the confirmed actions', async () => {
  const { name, path } = fakeDockerPath();
  const docker = await startFakeDocker(path, FAKE_CONTAINERS);
  try {
    await withApp({ CC_E2E_DOCKER_PIPE: name, CC_E2E_CONFIRM: 'accept' }, async (page) => {
      await page.evaluate(() => (location.hash = '#/infra'));
      await expect(page.getByRole('button', { name: 'Logs for shop-db-1' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Start shop-db-1' })).toHaveCount(0);
      await page.getByRole('link', { name: 'Container action settings' }).click();
      await page.getByRole('switch', { name: 'Allow container actions' }).click();
      await expect
        .poll(() => page.evaluate(() => window.api.infra.getSettings()))
        .toEqual({ allowContainerActions: true });
      await page.evaluate(() => (location.hash = '#/infra'));
      for (const action of ['Start', 'Restart', 'Stop']) {
        await page.getByRole('button', { name: `${action} shop-db-1` }).click();
        await expect(page.getByText('Action completed.')).toBeVisible();
      }
      await expect(page.getByRole('button', { name: 'Start shop-db-1' })).toBeVisible();
      expect(
        docker.requests
          .filter(({ method }) => method === 'POST')
          .map(({ url }) => url.split('/').pop()),
      ).toEqual(['start', 'restart?t=10', 'stop?t=10']);
    });
  } finally {
    await docker.close();
  }
});
