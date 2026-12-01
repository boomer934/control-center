// The test suites the user confirmed, per workspace (phase 5i.1, ADR 0025). They live in
// `<userData>/test-suites.json`, never in the repository: a project cannot confirm its own
// scripts. Each confirmation is the signature of the suite and its exact command, so a script that
// changed since (an agent may edit `package.json`) reads as not confirmed. Anything unreadable
// reads as nothing confirmed.
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { readLimited } from '../claude/models';

export const TEST_SUITES_FILE = 'test-suites.json';
const MAX_FILE_BYTES = 512 * 1024;
/** Workspaces remembered; the least recently confirmed go first. */
const MAX_WORKSPACES = 200;
const MAX_SUITES = 40;

const signature = z.string().regex(/^[0-9a-f]{64}$/);
const storedSchema = z.strictObject({
  v: z.literal(1),
  workspaces: z.record(z.string().regex(/^[0-9a-f]{64}$/), z.record(z.string().max(80), signature)),
});
type Stored = z.infer<typeof storedSchema>['workspaces'];

export function createTestSuiteStore(dataDir: string) {
  const file = join(dataDir, TEST_SUITES_FILE);
  let cached: Stored | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

  async function read(): Promise<Stored> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(file, 'r');
      const text = await readLimited(handle, MAX_FILE_BYTES);
      const parsed = text === undefined ? undefined : storedSchema.safeParse(JSON.parse(text));
      return parsed?.success ? parsed.data.workspaces : {};
    } catch {
      return {};
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return {
    /** The confirmed signatures of a workspace, by suite id. */
    get(workspaceId: string): Promise<Readonly<Record<string, string>>> {
      return enqueue(async () => ({ ...(cached ??= await read())[workspaceId] }));
    },
    /** Records the user's yes for one suite; false when it could not be saved. */
    confirm(workspaceId: string, suiteId: string, suiteSignature: string): Promise<boolean> {
      return enqueue(async () => {
        const current = (cached ??= await read());
        const suites = { ...current[workspaceId], [suiteId]: suiteSignature };
        const entries = Object.entries(suites).slice(-MAX_SUITES);
        const { [workspaceId]: _old, ...others } = current;
        const older = Object.entries(others).slice(-(MAX_WORKSPACES - 1));
        const build = (): Stored =>
          Object.fromEntries([...older, [workspaceId, Object.fromEntries(entries)]]);
        const text = (stored: Stored) => `${JSON.stringify({ v: 1, workspaces: stored })}\n`;
        let next = build();
        // never more than read() reads back: the least recently confirmed workspaces go first
        while (Buffer.byteLength(text(next)) > MAX_FILE_BYTES && older.length) {
          older.shift();
          next = build();
        }
        const parsed = storedSchema.safeParse({ v: 1, workspaces: next });
        if (!parsed.success || Buffer.byteLength(text(parsed.data.workspaces)) > MAX_FILE_BYTES)
          return false;
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(temporary, text(parsed.data.workspaces), { flag: 'wx' });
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

export type TestSuiteStore = ReturnType<typeof createTestSuiteStore>;
