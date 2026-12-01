// Settings › Infra (phase 6.0, ADR 0024): whether container actions are allowed at all. It lives in
// `<userData>/infra-settings.json`, read with a size limit and validated with zod; anything else
// (missing, too large, invalid) reads as the default, which is off.
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { InfraSettingsSchema, type InfraSettings } from '@control-center/ipc-contract';
import { z } from 'zod';
import { readLimited } from '../claude/models';

export const INFRA_SETTINGS_FILE = 'infra-settings.json';
const MAX_SETTINGS_BYTES = 4096;
export const DEFAULT_INFRA_SETTINGS: InfraSettings = { allowContainerActions: false };

const storedSchema = InfraSettingsSchema.extend({ v: z.literal(1) });

export function createInfraSettings(dataDir: string) {
  const file = join(dataDir, INFRA_SETTINGS_FILE);
  let cached: InfraSettings | undefined;
  let writing = Promise.resolve();

  async function read(): Promise<InfraSettings> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(file, 'r');
      const text = await readLimited(handle, MAX_SETTINGS_BYTES);
      const parsed = text === undefined ? undefined : storedSchema.safeParse(JSON.parse(text));
      return parsed?.success
        ? { allowContainerActions: parsed.data.allowContainerActions }
        : DEFAULT_INFRA_SETTINGS;
    } catch {
      return DEFAULT_INFRA_SETTINGS;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return {
    async get(): Promise<InfraSettings> {
      await writing;
      return (cached ??= await read());
    },
    /** Saves a valid value; false when it is invalid or could not be written (the old one stays). */
    set(value: InfraSettings): Promise<boolean> {
      const parsed = InfraSettingsSchema.safeParse(value);
      if (!parsed.success) return Promise.resolve(false);
      const next = parsed.data;
      const done = writing.then(async () => {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(temporary, `${JSON.stringify({ v: 1, ...next })}\n`, { flag: 'wx' });
          await rename(temporary, file);
          cached = next;
          return true;
        } catch {
          await rm(temporary, { force: true }).catch(() => undefined);
          return false;
        }
      });
      writing = done.then(() => undefined);
      return done;
    },
  };
}

export type InfraSettingsStore = ReturnType<typeof createInfraSettings>;
