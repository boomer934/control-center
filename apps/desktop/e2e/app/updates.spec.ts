import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from '../launch';

test('opens Settings with a notice when the update restart is declined', async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'cc-update-e2e-'));
  const { app, page } = await launchApp({ userDataDir });
  try {
    await app.evaluate(({ BrowserWindow, ipcMain }) => {
      ipcMain.removeHandler('app:restart-to-update');
      ipcMain.handle('app:restart-to-update', () => ({ restarting: false }));
      BrowserWindow.getAllWindows()[0]?.webContents.send('app:update-status', {
        phase: 'ready',
        version: '2.0.0',
      });
    });

    await page.getByRole('button', { name: 'Restart to update' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect(page.getByText('Could not restart to update. Try again.')).toBeVisible();
  } finally {
    await app.close();
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
