// What every agent session shares (phase 5j.1, ADR 0023): the access level a new session starts
// with. It lives in `<userData>/agent-preferences.json`, read with a size limit and validated with
// zod; anything else (missing, too large, invalid, `full`) reads as the built-in default. `full`
// is never a default: it is chosen per session and confirmed in a native dialog every time.
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentPreferencesSchema, type AgentPreferences } from '@control-center/ipc-contract';
import { z } from 'zod';
import { readLimited } from '../claude/models';

export const AGENT_PREFERENCES_FILE = 'agent-preferences.json';
const MAX_PREFERENCES_BYTES = 4096;
export const DEFAULT_AGENT_PREFERENCES: AgentPreferences = { defaultAccess: 'manual' };

const storedSchema = AgentPreferencesSchema.extend({ v: z.literal(1) });

export function createAgentPreferences(dataDir: string) {
  const file = join(dataDir, AGENT_PREFERENCES_FILE);
  let cached: AgentPreferences | undefined;
  let writing = Promise.resolve();

  async function read(): Promise<AgentPreferences> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(file, 'r');
      const text = await readLimited(handle, MAX_PREFERENCES_BYTES);
      const parsed = text === undefined ? undefined : storedSchema.safeParse(JSON.parse(text));
      return parsed?.success
        ? { defaultAccess: parsed.data.defaultAccess }
        : DEFAULT_AGENT_PREFERENCES;
    } catch {
      return DEFAULT_AGENT_PREFERENCES;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return {
    async get(): Promise<AgentPreferences> {
      await writing;
      return (cached ??= await read());
    },
    /** Saves a valid value; false when it is invalid or could not be written (the old one stays). */
    set(value: AgentPreferences): Promise<boolean> {
      const parsed = AgentPreferencesSchema.safeParse(value);
      if (!parsed.success) return Promise.resolve(false);
      const next = parsed.data;
      const done = writing.then(async () => {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          // inside the try: a folder that cannot be made now fails this save, not every later one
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
