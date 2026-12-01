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
  // The first read and every write run one after another: a read that started before a save can
  // never put the older value back once the save has answered.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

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
    get(): Promise<InfraSettings> {
      return enqueue(async () => (cached ??= await read()));
    },
    /** Saves a valid value; false when it is invalid or could not be written (the old one stays). */
    set(value: InfraSettings): Promise<boolean> {
      const parsed = InfraSettingsSchema.safeParse(value);
      if (!parsed.success) return Promise.resolve(false);
      const next = parsed.data;
      return enqueue(async () => {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(
            temporary,
            `${JSON.stringify({ v: 1, ...next })}
`,
            { flag: 'wx' },
          );
          await rename(temporary, file);
          cached = next;
          return true;
        } catch {
          await rm(temporary, { force: true }).catch(() => undefined);
          return false;
        }
      });
    },
  };
}

/**
 * The `infra:set-settings` rule (phase 6.0, ADR 0024): turning container actions on needs a yes in
 * the native dialog of the main process, so a renderer cannot turn them on by itself; turning them
 * off is immediate. A refusal leaves the saved value as it was.
 */
export async function saveInfraSettings(
  store: Pick<InfraSettingsStore, 'get' | 'set'>,
  value: InfraSettings,
  confirmEnable: () => Promise<boolean>,
): Promise<boolean> {
  const parsed = InfraSettingsSchema.safeParse(value);
  if (!parsed.success) return false;
  if (parsed.data.allowContainerActions && !(await store.get()).allowContainerActions) {
    if (!(await confirmEnable())) return false;
  }
  return store.set(parsed.data);
}

export type InfraSettingsStore = ReturnType<typeof createInfraSettings>;
