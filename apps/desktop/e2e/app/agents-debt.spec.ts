import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from '../launch';

test('Agents truncate a long command but retain its full title', async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'cc-agents-command-'));
  const { app, page } = await launchApp({ userDataDir });
  try {
    await page.setViewportSize({ width: 900, height: 800 });
    await page.evaluate(() => {
      window.location.hash = '#/map-lab?scene=replay&fixture=long-command';
    });
    const target = `npm run test -- ${'--include src/components/AgentPanel.test.tsx '.repeat(5).trim()}`;
    const agents = page.getByRole('region', { name: 'Agents', exact: true });
    const command = agents.getByTitle(target, { exact: true }).first();
    await expect(command).toHaveText(target);
    await expect(command).toHaveCSS('white-space', 'nowrap');
    await expect(command).toHaveCSS('text-overflow', 'ellipsis');
    expect(await command.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true,
    );
  } finally {
    await app.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test('Agents announce waiting and failures without timer updates', async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'cc-agents-'));
  const { app, page } = await launchApp({ userDataDir });
  try {
    await page.setViewportSize({ width: 900, height: 800 });
    const agents = page.getByRole('region', { name: 'Agents', exact: true });
    const timeline = page.getByRole('region', { name: 'Session timeline' });
    const position = timeline.getByRole('slider', { name: 'Replay position' });
    const announcements = page.getByTestId('agent-announcements');

    await page.evaluate(() => {
      window.location.hash = '#/map-lab?scene=replay&fixture=sessione-07';
    });
    await expect(announcements).toHaveAttribute('aria-live', 'polite');
    await position.press('Home');
    await expect(announcements).toHaveText('');
    const originalRegion = await announcements.elementHandle();
    await timeline.getByRole('button', { name: 'Permission requested', exact: true }).click();
    await expect(announcements).toHaveText('Claude: Waiting for you.');

    const waiting = agents.getByRole('button', { name: /Claude Waiting for you/ });
    const status = await waiting.textContent();
    await position.fill(String(Number(await position.inputValue()) + 1000));
    await expect(waiting).not.toHaveText(status!);
    await expect(announcements).toHaveText('Claude: Waiting for you.');
    expect(await originalRegion.evaluate((element) => element.isConnected)).toBe(true);

    await page.evaluate(() => {
      window.location.hash = '#/map-lab?scene=replay&fixture=sessione-02';
    });
    await timeline
      .getByRole('button', { name: /^Tool failed/ })
      .first()
      .click();
    await expect(announcements).toContainText('Claude: Failed.');
  } finally {
    await app.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});
