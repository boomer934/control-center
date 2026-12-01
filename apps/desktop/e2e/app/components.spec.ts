// Keyboard of the design-system controls of 5j.2 (Select, AccessPicker, Segmented,
// ProviderSwitch), on the components page, and the soft focus ring of tight rows.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchApp } from '../launch';

let app: ElectronApplication;
let page: Page;
let userDataDir: string;

test.beforeAll(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'cc-components-'));
  ({ app, page } = await launchApp({ userDataDir }));
  await page.setViewportSize({ width: 1280, height: 800 }).catch(() => undefined);
  await page.keyboard.press('Control+K');
  await page.getByTestId('palette-input').fill('components');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('components-page')).toBeVisible();
});

test.afterAll(async () => {
  await app?.close();
  rmSync(userDataDir, { recursive: true, force: true });
});

const activeOption = (listbox: ReturnType<Page['getByRole']>) =>
  listbox.evaluate((el) => {
    const id = el.getAttribute('aria-activedescendant');
    return id ? document.getElementById(id)?.textContent : null;
  });

test.describe('Select', () => {
  const trigger = () => page.getByTestId('demo-select').getByRole('button');
  // The open list of this select: the static, always-open demos on the page have their own.
  const listbox = () => page.locator('[role="listbox"][aria-label="Model"]:not(.is-static *)');

  test('opens with the arrows and moves, skipping disabled items', async () => {
    await trigger().focus();
    await page.keyboard.press('ArrowDown');
    await expect(listbox()).toBeFocused();
    await expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    expect(await activeOption(listbox())).toBe('Sonnet 5.5');
    await page.keyboard.press('ArrowDown');
    expect(await activeOption(listbox())).toBe('Haiku 5.5');
    // Sonnet 4 is disabled: the last reachable item is Haiku, and the list does not wrap.
    await page.keyboard.press('ArrowDown');
    expect(await activeOption(listbox())).toBe('Haiku 5.5');
    await page.keyboard.press('Home');
    expect(await activeOption(listbox())).toBe('Opus 5.5');
    await page.keyboard.press('End');
    expect(await activeOption(listbox())).toBe('Haiku 5.5');
  });

  test('finds an item by typing and picks it with Enter', async () => {
    await page.keyboard.press('o');
    expect(await activeOption(listbox())).toBe('Opus 5.5');
    await page.keyboard.press('Enter');
    await expect(listbox()).toHaveCount(0);
    await expect(trigger()).toBeFocused();
    await expect(trigger()).toHaveAttribute('aria-label', 'Model: Opus 5.5');
  });

  test('closes with Esc without changing the value, and the focus goes back', async () => {
    await page.keyboard.press('Enter');
    await expect(listbox()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(listbox()).toHaveCount(0);
    await expect(trigger()).toBeFocused();
    await expect(trigger()).toHaveAttribute('aria-label', 'Model: Opus 5.5');
    // The Esc stayed in the select: the page is still the components page.
    await expect(page.getByTestId('components-page')).toBeVisible();
  });

  test('picks with Space and closes on a click outside', async () => {
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await expect(trigger()).toHaveAttribute('aria-label', 'Model: Sonnet 5.5');
    await trigger().click();
    await expect(listbox()).toBeVisible();
    await page.getByRole('heading', { name: 'Components' }).click();
    await expect(listbox()).toHaveCount(0);
  });

  test('uses the soft ring, not an offset outline, for the focus', async () => {
    // :focus-visible follows the keyboard: reach the trigger with Tab, as a keyboard user does.
    await trigger().focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(trigger()).toBeFocused();
    const ring = await trigger().evaluate((el) => {
      const css = getComputedStyle(el);
      return { outline: css.outlineStyle, shadow: css.boxShadow };
    });
    expect(ring.outline).toBe('none');
    expect(ring.shadow).not.toBe('none');
  });
});

test.describe('AccessPicker', () => {
  test('moves to Full access from the keyboard and marks the trigger', async () => {
    const picker = page.getByTestId('demo-access');
    await picker.getByRole('button').focus();
    await page.keyboard.press('ArrowDown');
    const listbox = page.locator('[role="listbox"][aria-label="Access"]:not(.is-static *)');
    await expect(listbox.getByRole('option')).toHaveText([
      /Manual.*Asks before edits and commands/,
      /Accept edits.*Edits in this worktree apply, commands ask/,
      /Full access.*No prompts, no sandbox/,
    ]);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(picker.getByRole('button')).toHaveAttribute('aria-label', 'Access: Full access');
    await expect(picker.locator('.access-pick')).toHaveClass(/is-full/);
  });
});

test.describe('Segmented', () => {
  const group = () => page.getByTestId('demo-segmented').getByRole('radiogroup');

  test('is one tab stop and moves with the arrows, skipping disabled segments', async () => {
    await expect(group().locator('[tabindex="0"]')).toHaveCount(1);
    await group().getByRole('radio', { name: 'Compact' }).focus();
    await page.keyboard.press('ArrowRight');
    const comfortable = group().getByRole('radio', { name: 'Comfortable' });
    await expect(comfortable).toBeFocused();
    await expect(comfortable).toHaveAttribute('aria-checked', 'true');
    // Auto is disabled: the next arrow wraps back to Compact.
    await page.keyboard.press('ArrowRight');
    await expect(group().getByRole('radio', { name: 'Compact' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.keyboard.press('End');
    await expect(comfortable).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Home');
    await expect(group().getByRole('radio', { name: 'Compact' })).toBeFocused();
  });
});

test.describe('ProviderSwitch', () => {
  test('switches agent from the keyboard', async () => {
    const group = page.getByTestId('demo-provider').getByRole('radiogroup', { name: 'Agent' });
    await group.getByRole('radio', { name: 'Claude' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(group.getByRole('radio', { name: 'Codex' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('is disabled during a turn and says why', async () => {
    const busy = page.getByRole('radiogroup', { name: 'Agent' }).nth(2);
    await expect(busy).toHaveAttribute('title', 'Stop the turn to switch agent');
    await expect(busy.getByRole('radio')).toHaveCount(2);
    for (const radio of await busy.getByRole('radio').all()) await expect(radio).toBeDisabled();
  });
});
