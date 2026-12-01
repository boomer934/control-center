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
 * user who confirms by reflex. The window is looked up by process and exact title, brought to the
 * front, and Enter is sent only if it really is the foreground window: a key never lands in
 * another app, and a dialog that never shows up fails the test instead of passing it. Windows only.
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
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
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
Add-Type -AssemblyName System.Windows.Forms
for ($i = 0; $i -lt 50; $i++) {
  $hwnd = [CcDialog]::Find($AppPid, $Title)
  if ($hwnd -ne [IntPtr]::Zero) {
    [void][CcDialog]::SetForegroundWindow($hwnd)
    Start-Sleep -Milliseconds 200
    if ([CcDialog]::GetForegroundWindow() -ne $hwnd) { exit 2 }
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    exit 0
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
    await expect(page.evaluate(() => window.api.infra.dockerContainers())).resolves.toEqual({
      status: 'unavailable',
    });
    await expect(
      page.evaluate((id) => window.api.infra.dockerLogsSubscribe({ id }), FAKE_WEB_ID),
    ).resolves.toBe('unavailable');
  });
});
