// The Docker Engine API client of the main process (phase 6.0, ADR 0024). No dependency: plain
// `http.request` on the local named pipe, only the endpoints below, every answer checked with zod
// before use. The caller never chooses a path, a method or a host: it passes a container id that
// already matched `DockerContainerIdSchema` and one of `DOCKER_ACTIONS`.
import { request, type IncomingMessage } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import {
  DOCKER_CONTAINER_STATES,
  DockerContainerIdSchema,
  type DockerAction,
  type DockerContainer,
  type DockerLogLine,
  type DockerStats,
} from '@control-center/ipc-contract';
import { makeTextCleaner } from '@control-center/event-schema';
import { z } from 'zod';

/** The Docker Desktop engine on Windows. `DOCKER_HOST` and contexts are not read (ADR 0024). */
export const DOCKER_PIPE = '\\\\.\\pipe\\docker_engine';

const MAX_JSON_BYTES = 1024 * 1024;
const READ_TIMEOUT_MS = 4000;
/**
 * `stop` and `restart` give the container 10 s before the Engine kills it. The service answers the
 * renderer after `ACTION_ANSWER_MS` (docker-service.ts) and keeps the action locked until the
 * Engine answers; this is only the hard limit after which the request is dropped.
 */
const ACTION_TIMEOUT_MS = 300_000;
const STOP_GRACE_S = 10;
const MAX_CONTAINERS = 512;
export const MAX_LOG_LINE = 4096;
export const LOG_TAIL = 200;
/**
 * The largest multiplexed frame accepted. The Engine splits log messages at 16 KiB; anything far
 * larger is a corrupt header, and reading it would swallow the frames after it as text.
 */
export const MAX_LOG_FRAME = 1024 * 1024;

/** Why the Engine could not be used: not there, or there but answering something unexpected. */
export class DockerError extends Error {
  constructor(
    readonly code: 'unavailable' | 'not-found' | 'failed',
    message: string,
    /**
     * The request had been sent when it failed without an answer: the Engine may have received it
     * and may still be doing it, so the outcome is unknown rather than "not done".
     */
    readonly sent = false,
  ) {
    super(message);
    this.name = 'DockerError';
  }
}

// ── Engine answers (only the fields used; the rest is dropped) ───────────────

const engineContainer = z.object({
  Id: DockerContainerIdSchema,
  Names: z.array(z.string().max(512)).max(16).nullish(),
  Image: z.string().max(1024),
  State: z.enum(DOCKER_CONTAINER_STATES),
  Status: z.string().max(1024).nullish(),
  Ports: z
    .array(
      z.object({
        IP: z.string().max(64).nullish(),
        PrivatePort: z.int().min(0).max(65_535),
        PublicPort: z.int().min(0).max(65_535).nullish(),
        Type: z.enum(['tcp', 'udp', 'sctp']),
      }),
    )
    .max(256)
    .nullish(),
  Labels: z.record(z.string().max(512), z.string().max(4096)).nullish(),
  Created: z.int().nonnegative(),
});

const engineInspect = z.object({
  Id: DockerContainerIdSchema,
  Name: z.string().max(512),
  Config: z.object({ Image: z.string().max(1024), Tty: z.boolean() }),
  State: z.object({
    Status: z.enum(DOCKER_CONTAINER_STATES),
    // RFC 3339; the Engine writes it each time the container starts
    StartedAt: z.string().max(64).nullish(),
  }),
});

export interface DockerInspect {
  id: string;
  name: string;
  image: string;
  state: DockerContainer['state'];
  /** When the container last started, as the Engine wrote it ('' if never). */
  startedAt: string;
  tty: boolean;
}

// ── Text ─────────────────────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]?/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** A log line as text only: no escape sequence, no control character but tab, bounded. */
export function cleanLogText(text: string): string {
  return text.replace(ESCAPES, '').replace(CONTROLS, '').slice(0, MAX_LOG_LINE);
}

const redact = makeTextCleaner('');

/** Names, images, statuses: one line, home folders as `~`, secrets redacted, bounded. */
export function cleanLabel(text: string, max = 256): string {
  return redact(text.replace(ESCAPES, '').replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim()).slice(
    0,
    max,
  );
}

export function toContainer(raw: z.infer<typeof engineContainer>): DockerContainer {
  const name = raw.Names?.[0]?.replace(/^\//, '') ?? '';
  const project = raw.Labels?.['com.docker.compose.project'];
  return {
    id: raw.Id,
    name: cleanLabel(name || raw.Id.slice(0, 12)),
    image: cleanLabel(raw.Image),
    state: raw.State,
    status: cleanLabel(raw.Status ?? '', 128),
    ports: (raw.Ports ?? []).slice(0, 64).map((p) => ({
      privatePort: p.PrivatePort,
      publicPort: p.PublicPort ?? null,
      ip: p.IP ? cleanLabel(p.IP, 64) : null,
      type: p.Type,
    })),
    composeProject: project ? cleanLabel(project) : null,
    created: raw.Created,
  };
}

/** Engine entries one by one: a container the schema does not know is left out, not the list. */
export function parseContainerList(data: unknown): DockerContainer[] {
  if (!Array.isArray(data)) throw new DockerError('failed', 'Unexpected container list');
  const out: DockerContainer[] = [];
  for (const item of data) {
    if (out.length >= MAX_CONTAINERS) break;
    const parsed = engineContainer.safeParse(item);
    if (parsed.success) out.push(toContainer(parsed.data));
  }
  return out;
}

// ── Transport ────────────────────────────────────────────────────────────────

interface Call {
  method: 'GET' | 'POST';
  path: string;
  timeoutMs: number;
  /** The timeout covers only the wait for the answer's headers (a follow stream). */
  headersOnly?: boolean;
  signal?: AbortSignal;
}

const isConnectionError = (error: unknown) =>
  error instanceof Error &&
  ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EACCES', 'EPERM'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  );

function open(socketPath: string, call: Call): Promise<IncomingMessage> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), call.timeoutMs);
  const signal = call.signal ? AbortSignal.any([call.signal, timeout.signal]) : timeout.signal;
  return new Promise((resolve, reject) => {
    let answered = false;
    let sent = false;
    const fail = (code: DockerError['code'], message: string) => {
      clearTimeout(timer);
      reject(new DockerError(code, message, sent));
    };
    const req = request(
      {
        socketPath,
        path: call.path,
        method: call.method,
        agent: false,
        signal,
        // no body: the actions take their arguments in the query string
        headers: { Host: 'docker', ...(call.method === 'POST' && { 'Content-Length': 0 }) },
      },
      (response) => {
        answered = true;
        if (call.headersOnly) clearTimeout(timer);
        else response.once('close', () => clearTimeout(timer));
        resolve(response);
      },
    );
    req.once('error', (error) => {
      if (isConnectionError(error) || signal.aborted)
        fail('unavailable', 'Docker Engine unavailable');
      else fail('failed', 'Docker request failed');
    });
    // The Engine API never switches protocol: whatever answers that way is not the Engine.
    req.once('upgrade', (_response, socket) => {
      socket.destroy();
      fail('failed', 'Docker answered with a protocol switch');
    });
    // closed before any answer and without an error (Node does that in a few cases): the promise
    // must still settle, or the caller keeps its slot forever
    req.once('close', () => {
      if (!answered) fail('unavailable', 'Docker Engine unavailable');
    });
    // the whole request reached the pipe: from here a failure leaves the outcome unknown
    req.once('finish', () => {
      sent = true;
    });
    req.end();
  });
}

function readBody(response: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        response.destroy();
        reject(new DockerError('failed', 'Docker response too large'));
        return;
      }
      chunks.push(chunk);
    });
    response.once('error', () =>
      reject(new DockerError('unavailable', 'Docker Engine unavailable')),
    );
    response.once('end', () => resolve(Buffer.concat(chunks, size)));
    // cut before its end (timeout, Engine gone): a no-op once `end` has resolved
    response.once('close', () =>
      reject(new DockerError('unavailable', 'Docker Engine unavailable')),
    );
  });
}

async function getJson(socketPath: string, path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await open(socketPath, {
    method: 'GET',
    path,
    timeoutMs: READ_TIMEOUT_MS,
    signal,
  });
  if (response.statusCode === 404) {
    response.resume();
    throw new DockerError('not-found', 'No such container');
  }
  if (response.statusCode !== 200) {
    response.resume();
    throw new DockerError('failed', 'Docker request failed');
  }
  const body = await readBody(response, MAX_JSON_BYTES);
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new DockerError('failed', 'Docker answered something else than JSON');
  }
}

const containerPath = (id: string) => `/containers/${DockerContainerIdSchema.parse(id)}`;

const counter = z.int().nonnegative();
// Linux CPU counters are nanoseconds and can exceed JS's safe-integer range on long uptimes.
const cpuCounter = z.number().nonnegative();
const cpuSample = z.object({
  cpu_usage: z
    .object({ total_usage: cpuCounter, percpu_usage: z.array(cpuCounter).optional() })
    .optional(),
  system_cpu_usage: cpuCounter.optional(),
  online_cpus: counter.optional(),
});
const engineStats = z.object({
  id: DockerContainerIdSchema,
  read: z.string().optional(),
  preread: z.string().optional(),
  num_procs: counter.optional(),
  cpu_stats: cpuSample,
  precpu_stats: cpuSample,
  memory_stats: z.object({
    usage: counter.optional(),
    privateworkingset: counter.optional(),
    stats: z
      .object({ total_inactive_file: counter.optional(), inactive_file: counter.optional() })
      .optional(),
  }),
});

export async function readDockerStats(
  socketPath: string,
  id: string,
  signal: AbortSignal,
): Promise<DockerStats | null> {
  const parsed = engineStats.safeParse(
    await getJson(socketPath, `${containerPath(id)}/stats?stream=false`, signal),
  );
  if (!parsed.success || parsed.data.id !== id) return null;
  const {
    cpu_stats: cpu,
    precpu_stats: previous,
    memory_stats: memory,
    num_procs,
    read,
    preread,
  } = parsed.data;
  const used = cpu.cpu_usage?.total_usage;
  const before = previous.cpu_usage?.total_usage;
  const cpus = cpu.online_cpus || cpu.cpu_usage?.percpu_usage?.length || 0;
  const system = cpu.system_cpu_usage;
  const previousSystem = previous.system_cpu_usage;
  let cpuPercent: number | null = null;
  if (used !== undefined && before !== undefined && used >= before) {
    if (system !== undefined && previousSystem && system > previousSystem && cpus > 0) {
      cpuPercent = ((used - before) / (system - previousSystem)) * cpus * 100;
    } else if (num_procs && read && preread && !preread.startsWith('0001-')) {
      const intervals = (Date.parse(read) - Date.parse(preread)) * 10_000 * num_procs;
      if (intervals > 0) cpuPercent = ((used - before) / intervals) * 100;
    }
  }
  const inactive = memory.stats?.total_inactive_file ?? memory.stats?.inactive_file;
  const memoryBytes =
    memory.privateworkingset ??
    (memory.usage === undefined
      ? null
      : inactive !== undefined && inactive < memory.usage
        ? memory.usage - inactive
        : memory.usage);
  return {
    cpuPercent: cpuPercent !== null && Number.isFinite(cpuPercent) ? cpuPercent : null,
    memoryBytes,
  };
}

export interface DockerEngine {
  list(signal?: AbortSignal): Promise<DockerContainer[]>;
  inspect(id: string, signal?: AbortSignal): Promise<DockerInspect>;
  systemTime(signal: AbortSignal): Promise<string | null>;
  act(id: string, action: DockerAction): Promise<void>;
  /** The follow stream of a container's logs; the caller decodes it and aborts it. */
  logs(id: string, signal: AbortSignal): Promise<IncomingMessage>;
}

export function createDockerEngine(socketPath: string = DOCKER_PIPE): DockerEngine {
  return {
    async list(signal) {
      return parseContainerList(await getJson(socketPath, '/containers/json?all=1', signal));
    },
    async inspect(id, signal) {
      const parsed = engineInspect.safeParse(
        await getJson(socketPath, `${containerPath(id)}/json`, signal),
      );
      if (!parsed.success || parsed.data.Id !== id)
        throw new DockerError('failed', 'Unexpected inspect');
      const { Name, Config, State } = parsed.data;
      return {
        id,
        name: cleanLabel(Name.replace(/^\//, '') || id.slice(0, 12)),
        image: cleanLabel(Config.Image),
        state: State.Status,
        startedAt: State.StartedAt ?? '',
        tty: Config.Tty,
      };
    },
    async systemTime(signal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
      const result = engineClock.safeParse(await getJson(socketPath, '/info', deadline));
      return result.success ? normalizeDockerTime(result.data.SystemTime) : null;
    },
    async act(id, action) {
      const query = action === 'start' ? '' : `?t=${STOP_GRACE_S}`;
      const response = await open(socketPath, {
        method: 'POST',
        path: `${containerPath(id)}/${action}${query}`,
        timeoutMs: ACTION_TIMEOUT_MS,
      });
      response.resume();
      // 304: already started / already stopped, which is what was asked
      if (response.statusCode === 204 || response.statusCode === 304) return;
      if (response.statusCode === 404) throw new DockerError('not-found', 'No such container');
      throw new DockerError('failed', 'Docker action failed');
    },
    async logs(id, signal) {
      const response = await open(socketPath, {
        method: 'GET',
        path: `${containerPath(id)}/logs?follow=1&stdout=1&stderr=1&tail=${LOG_TAIL}&timestamps=1`,
        // the stream lives until aborted; the timeout covers only the answer's headers
        timeoutMs: READ_TIMEOUT_MS,
        headersOnly: true,
        signal,
      });
      if (response.statusCode === 200) return response;
      response.resume();
      throw new DockerError(response.statusCode === 404 ? 'not-found' : 'failed', 'Docker logs');
    },
  };
}

// ── Log stream ───────────────────────────────────────────────────────────────

/**
 * Turns the bytes of `/containers/{id}/logs` into lines. Without a TTY the Engine multiplexes
 * frames (`[stream, 0, 0, 0, size:u32be]` + payload); with a TTY the stream is raw stdout. UTF-8
 * is decoded per stream across chunk boundaries; a line longer than `MAX_LOG_LINE` is cut there and
 * the rest of it, up to the next newline, is skipped. A frame with an unknown stream, non-zero
 * reserved bytes or a size over `MAX_LOG_FRAME` throws, and so does `end()` in the middle of a
 * frame: the caller ends the subscription as `failed`.
 */
export interface DecodedDockerLogLine extends DockerLogLine {
  /** UTC RFC3339 with nine fractional digits, so lexical order preserves nanoseconds. */
  timestamp?: string;
}

const engineClock = z.object({ SystemTime: z.string().max(35) });
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/;
const MAX_TIMESTAMP_PREFIX = 36;

function normalizeDockerTime(value: string): string | null {
  const stamp = TIMESTAMP.exec(value);
  if (!stamp) return null;
  const seconds = Date.parse(`${stamp[1]}${stamp[3]}`);
  if (!Number.isFinite(seconds)) return null;
  return `${new Date(seconds).toISOString().slice(0, -5)}.${(stamp[2] ?? '').padEnd(9, '0')}Z`;
}

export function createLogDecoder(tty: boolean, timestamps = false) {
  type Stream = DockerLogLine['stream'];
  const maxPartial = MAX_LOG_LINE + (timestamps ? MAX_TIMESTAMP_PREFIX : 0);
  const state = {
    stdout: { decoder: new StringDecoder('utf8'), partial: '', skipping: false },
    stderr: { decoder: new StringDecoder('utf8'), partial: '', skipping: false },
  };
  let header = Buffer.alloc(0);
  let remaining = 0;
  let current: Stream | null = null;

  function line(stream: Stream, raw: string): DecodedDockerLogLine {
    const separator = timestamps ? raw.indexOf(' ') : -1;
    const timestamp =
      separator > 0 && separator < MAX_TIMESTAMP_PREFIX
        ? normalizeDockerTime(raw.slice(0, separator))
        : null;
    const text = timestamp ? raw.slice(separator + 1) : raw;
    return {
      stream,
      text: cleanLogText(text.replace(/\r$/, '')),
      ...(timestamp ? { timestamp } : {}),
    };
  }

  function text(stream: Stream, chunk: string, out: DecodedDockerLogLine[]): void {
    const s = state[stream];
    const parts = (s.partial + chunk).split('\n');
    s.partial = parts.pop() ?? '';
    for (const part of parts) {
      if (s.skipping) s.skipping = false;
      else out.push(line(stream, part));
    }
    if (s.partial.length > maxPartial) {
      if (!s.skipping) out.push(line(stream, s.partial));
      s.partial = '';
      s.skipping = true;
    }
  }

  return {
    push(chunk: Buffer): DecodedDockerLogLine[] {
      const out: DecodedDockerLogLine[] = [];
      if (tty) {
        text('stdout', state.stdout.decoder.write(chunk), out);
        return out;
      }
      let offset = 0;
      while (offset < chunk.length) {
        if (remaining === 0) {
          const need = 8 - header.length;
          header = Buffer.concat([header, chunk.subarray(offset, offset + need)]);
          offset += Math.min(need, chunk.length - offset);
          if (header.length < 8) break;
          const kind = header[0];
          current = kind === 2 ? 'stderr' : kind === 1 || kind === 0 ? 'stdout' : null;
          remaining = header.readUInt32BE(4);
          const reserved = header[1] !== 0 || header[2] !== 0 || header[3] !== 0;
          header = Buffer.alloc(0);
          if (current === null || reserved || remaining > MAX_LOG_FRAME)
            throw new DockerError('failed', 'Unexpected log frame');
          continue;
        }
        const take = Math.min(remaining, chunk.length - offset);
        const payload = chunk.subarray(offset, offset + take);
        offset += take;
        remaining -= take;
        if (current) text(current, state[current].decoder.write(payload), out);
      }
      return out;
    },
    /** The last line without a newline, when the stream ends; throws in the middle of a frame. */
    end(): DecodedDockerLogLine[] {
      if (header.length > 0 || remaining > 0)
        throw new DockerError('failed', 'Log stream cut inside a frame');
      const out: DecodedDockerLogLine[] = [];
      for (const stream of ['stdout', 'stderr'] as const) {
        const s = state[stream];
        const rest = s.partial + s.decoder.end();
        if (rest && !s.skipping) out.push(line(stream, rest));
        s.partial = '';
      }
      return out;
    },
  };
}
