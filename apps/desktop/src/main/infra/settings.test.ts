import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInfraSettings, DEFAULT_INFRA_SETTINGS, INFRA_SETTINGS_FILE } from './settings';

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
});
