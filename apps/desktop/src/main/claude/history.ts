import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ClaudeHistoryRecordSchema,
  ClaudeWorktreeSchema,
  type ClaudeHistoryRecord,
  type ClaudeHistorySummary,
} from '@control-center/ipc-contract/claude';
import { migrateAgentEvent } from '@control-center/event-schema';
import { z } from 'zod';

export const ClaudeNativeSessionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const sessionIdRecord = z.strictObject({ kind: z.literal('resume'), id: ClaudeNativeSessionId });
const historyId = z.uuid();
const workspaceKey = z.string().regex(/^[a-f0-9]{64}$/);
const header = z.strictObject({ version: z.literal(1), title: z.string().max(120) });
type Record = ClaudeHistoryRecord | z.infer<typeof sessionIdRecord>;

const MAX_HISTORY_BYTES = 12 * 1024 * 1024;
const MAX_HISTORY_SESSIONS = 25;
/**
 * How far into a file the list looks for the session's worktree (phase 5j.1): the record follows
 * the first prompt, which is at most 100 000 characters.
 */
const MAX_HEAD_BYTES = 512 * 1024;
const HEAD_CHUNK_BYTES = 16 * 1024;
const MAX_HEADER_BYTES = 1024;

/**
 * The title and the first worktree record of a history file, read a chunk at a time until the
 * worktree is found or `MAX_HEAD_BYTES` were read: most files stop after the first chunk.
 * Undefined when the header is missing or invalid.
 */
async function readHead(path: string) {
  const handle = await open(path, 'r');
  try {
    let pending = Buffer.alloc(0);
    let offset = 0;
    let title: string | undefined;
    for (;;) {
      const chunk = Buffer.alloc(HEAD_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      offset += bytesRead;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      const end = bytesRead === 0 ? pending.length : pending.lastIndexOf(10) + 1;
      // whole lines only: a UTF-8 character is never cut in the middle
      const lines = pending.toString('utf8', 0, end).split('\n');
      pending = pending.subarray(end);
      for (const line of lines) {
        if (!line) continue;
        if (title === undefined) {
          const metadata = header.safeParse(parse(line));
          if (!metadata.success) return undefined;
          title = metadata.data.title;
          continue;
        }
        if (!line.startsWith('{"kind":"worktree"')) continue;
        const record = ClaudeWorktreeSchema.safeParse(parse(line));
        if (record.success)
          return { title, worktree: { name: record.data.name, branch: record.data.branch } };
      }
      if (title === undefined && (end > 0 || offset >= MAX_HEADER_BYTES)) return undefined;
      if (bytesRead === 0 || offset >= MAX_HEAD_BYTES)
        return title === undefined ? undefined : { title };
    }
  } finally {
    await handle.close();
  }
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Event records saved by an older app carry older AgentEvents: migrate them, then validate. */
function migrateRecord(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const record = value as { kind?: unknown; events?: unknown };
  if (record.kind !== 'events' || !Array.isArray(record.events)) return value;
  return { ...record, events: record.events.map(migrateAgentEvent) };
}

/** The saved sessions of one provider, under `<dataDir>/<folder>/<workspace>/<id>.jsonl`. */
export function createClaudeHistory(
  dataDir: string,
  folder: 'claude-history' | 'codex-history' = 'claude-history',
) {
  const base = join(dataDir, folder);
  const writes = new Map<string, Promise<void>>();
  const directory = (workspaceId: string) => join(base, workspaceKey.parse(workspaceId));
  const file = (workspaceId: string, id: string) =>
    join(directory(workspaceId), historyId.parse(id) + '.jsonl');

  async function ensureDirectory(workspaceId: string) {
    for (const path of [base, directory(workspaceId)]) {
      await mkdir(path, { recursive: true });
      if (!(await lstat(path)).isDirectory()) throw new Error('Invalid Claude history directory');
    }
  }

  async function exists(workspaceId: string) {
    try {
      return (
        (await lstat(base)).isDirectory() && (await lstat(directory(workspaceId))).isDirectory()
      );
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  return {
    writer(workspaceId: string, id: string, resume: boolean, failed: () => void) {
      const path = file(workspaceId, id);
      let started = resume;
      let created = resume;
      let queuedBytes = 0;
      let accepting = true;
      let disabled = false;
      let checkTail = resume;
      let queue = Promise.resolve();
      return (record: Record) => {
        if (disabled || !accepting || (!started && record.kind !== 'prompt')) return;
        const first = !started && record.kind === 'prompt';
        started = true;
        const metadata = first
          ? JSON.stringify({
              version: 1,
              title: record.text.replace(/\s+/g, ' ').trim().slice(0, 120),
            }) + '\n'
          : '';
        const line = metadata + JSON.stringify(record) + '\n';
        const bytes = Buffer.byteLength(line);
        // Bound the backlog even when the filesystem is slower than the incoming stream.
        const overflow = queuedBytes + bytes > MAX_HISTORY_BYTES;
        if (overflow) accepting = false;
        else queuedBytes += bytes;

        const append = queue.then(async () => {
          if (disabled) return;
          if (overflow) throw new Error('Claude history size limit reached');
          await ensureDirectory(workspaceId);
          if (created && !(await lstat(path)).isFile())
            throw new Error('Invalid Claude history file');
          const handle = await open(path, created ? (checkTail ? 'a+' : 'a') : 'ax', 0o600);
          try {
            const { size } = await handle.stat();
            const tail = Buffer.alloc(1, 10);
            if (checkTail && size > 0) await handle.read(tail, 0, 1, size - 1);
            // A preceding process may have stopped in the middle of a line.
            const separator = tail[0] === 10 ? '' : '\n';
            if (size + bytes + separator.length > MAX_HISTORY_BYTES)
              throw new Error('Claude history size limit reached');
            await handle.writeFile(separator + line);
            created = true;
            checkTail = false;
          } finally {
            await handle.close();
          }
        });
        const settled = append
          .catch(() => {
            disabled = true;
            failed();
          })
          .finally(() => {
            if (!overflow) queuedBytes -= bytes;
            if (writes.get(path) === settled) writes.delete(path);
          });
        queue = settled;
        writes.set(path, settled);
      };
    },

    async flush(workspaceId: string, id: string) {
      await writes.get(file(workspaceId, id));
    },

    async list(workspaceId: string): Promise<ClaudeHistorySummary[]> {
      const dir = directory(workspaceId);
      await Promise.all(
        [...writes].filter(([path]) => dirname(path) === dir).map(([, write]) => write),
      );
      if (!(await exists(workspaceId))) return [];
      const summaries = [];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const id = entry.name.slice(0, -6);
        if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !historyId.safeParse(id).success)
          continue;
        const path = file(workspaceId, id);
        const info = await lstat(path).catch((error: unknown) => {
          if (!missing(error)) throw error;
        });
        if (info?.isFile()) summaries.push({ id, updatedAt: info.mtime.toISOString() });
      }
      summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const result = [];
      for (const summary of summaries.slice(0, MAX_HISTORY_SESSIONS)) {
        const head = await readHead(file(workspaceId, summary.id));
        if (head) result.push({ ...summary, ...head });
      }
      return result;
    },

    async read(workspaceId: string, id: string) {
      const path = file(workspaceId, id);
      await writes.get(path);
      if (!(await exists(workspaceId))) return null;
      try {
        if (!(await lstat(path)).isFile()) return null;
        const handle = await open(path, 'r');
        try {
          const { size } = await handle.stat();
          if (size > MAX_HISTORY_BYTES) return null;
          const buffer = Buffer.alloc(size);
          const { bytesRead } = await handle.read(buffer, 0, size, 0);
          const [first, ...lines] = buffer.toString('utf8', 0, bytesRead).split('\n');
          if (!first || !header.safeParse(parse(first)).success) return null;
          let resume: string | undefined;
          const records: ClaudeHistoryRecord[] = [];
          for (const line of lines) {
            if (!line) continue;
            const value = parse(line);
            const meta = sessionIdRecord.safeParse(value);
            if (meta.success) {
              resume = meta.data.id;
              continue;
            }
            const record = ClaudeHistoryRecordSchema.safeParse(migrateRecord(value));
            if (record.success) records.push(record.data);
          }
          return { records, resume };
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
