import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInfraSettings,
  DEFAULT_INFRA_SETTINGS,
  INFRA_SETTINGS_FILE,
  saveInfraSettings,
} from './settings';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cc-infra-settings-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('infra settings', () => {
  it('keep container actions off by default', async () => {
    expect(DEFAULT_INFRA_SETTINGS).toEqual({ allowContainerActions: false });
    await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
  });

  it('save the switch and read it back in a new instance', async () => {
    await expect(createInfraSettings(dir).set({ allowContainerActions: true })).resolves.toBe(true);
    await expect(createInfraSettings(dir).get()).resolves.toEqual({ allowContainerActions: true });
    expect(JSON.parse(await readFile(join(dir, INFRA_SETTINGS_FILE), 'utf8'))).toEqual({
      v: 1,
      allowContainerActions: true,
    });
  });

  it('read anything unexpected in the file as off', async () => {
    for (const content of [
      '{"allowContainerActions":true}',
      '{"v":1,"allowContainerActions":"yes"}',
      '{"v":1,"allowContainerActions":true,"extra":1}',
      'not json',
      `{"v":1,"allowContainerActions":true,"pad":"${'x'.repeat(5000)}"}`,
    ]) {
      await writeFile(join(dir, INFRA_SETTINGS_FILE), content);
      await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
    }
  });

  it('refuse an invalid value and keep the old one', async () => {
    const settings = createInfraSettings(dir);
    await settings.set({ allowContainerActions: true });
    await expect(
      settings.set({ allowContainerActions: 'yes' } as unknown as {
        allowContainerActions: boolean;
      }),
    ).resolves.toBe(false);
    await expect(settings.get()).resolves.toEqual({ allowContainerActions: true });
  });

  it('never let a first read that started before a save put the old value back', async () => {
    await writeFile(join(dir, INFRA_SETTINGS_FILE), '{"v":1,"allowContainerActions":true}');
    const settings = createInfraSettings(dir);
    const first = settings.get();
    const saved = settings.set({ allowContainerActions: false });
    await expect(first).resolves.toEqual({ allowContainerActions: true });
    await expect(saved).resolves.toBe(true);
    await expect(settings.get()).resolves.toEqual({ allowContainerActions: false });
  });
});

describe('saveInfraSettings', () => {
  it('turn container actions on only after a yes, and keep them off on a refusal', async () => {
    const settings = createInfraSettings(dir);
    const refuse = vi.fn(async () => false);
    await expect(
      saveInfraSettings(settings, { allowContainerActions: true }, refuse),
    ).resolves.toBe(false);
    expect(refuse).toHaveBeenCalledOnce();
    await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);

    const accept = vi.fn(async () => true);
    await expect(
      saveInfraSettings(settings, { allowContainerActions: true }, accept),
    ).resolves.toBe(true);
    await expect(createInfraSettings(dir).get()).resolves.toEqual({ allowContainerActions: true });
  });

  it('turn them off, or keep them on, without asking', async () => {
    const settings = createInfraSettings(dir);
    await settings.set({ allowContainerActions: true });
    const ask = vi.fn(async () => false);
    await expect(saveInfraSettings(settings, { allowContainerActions: true }, ask)).resolves.toBe(
      true,
    );
    await expect(saveInfraSettings(settings, { allowContainerActions: false }, ask)).resolves.toBe(
      true,
    );
    expect(ask).not.toHaveBeenCalled();
    await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
  });

  it('refuse an invalid value without asking', async () => {
    const ask = vi.fn(async () => true);
    await expect(
      saveInfraSettings(
        createInfraSettings(dir),
        { allowContainerActions: 'yes' } as unknown as { allowContainerActions: boolean },
        ask,
      ),
    ).resolves.toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuse a late "on" when a "turn off" lands while the dialog is open', async () => {
    const settings = createInfraSettings(dir);
    const saved = saveInfraSettings(settings, { allowContainerActions: true }, async () => {
      await settings.set({ allowContainerActions: false });
      return true;
    });
    await expect(saved).resolves.toBe(false);
    await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
  });

  it('refuse a "keep on" that would undo a "turn off" saved after its read', async () => {
    const settings = createInfraSettings(dir);
    await settings.set({ allowContainerActions: true });
    const ask = vi.fn(async () => true);
    // the read sees "on", the off is queued right behind it, the "on" write comes after both
    const keepOn = saveInfraSettings(settings, { allowContainerActions: true }, ask);
    const off = saveInfraSettings(settings, { allowContainerActions: false }, ask);
    await expect(off).resolves.toBe(true);
    await expect(keepOn).resolves.toBe(false);
    expect(ask).not.toHaveBeenCalled();
    await expect(createInfraSettings(dir).get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
  });

  it('refuse a save tied to a revision that another save has passed', async () => {
    const settings = createInfraSettings(dir);
    const { revision } = await settings.read();
    await settings.set({ allowContainerActions: false });
    await expect(settings.set({ allowContainerActions: true }, revision)).resolves.toBe(false);
    await expect(settings.get()).resolves.toEqual(DEFAULT_INFRA_SETTINGS);
  });
});
