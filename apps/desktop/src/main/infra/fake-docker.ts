// A simulated Docker Engine for the tests (phase 6.0): an HTTP server on a local named pipe that
// answers only the endpoints the app uses and records every request. Never imported by the app.
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FakeContainer {
  Id: string;
  Names?: string[];
  Image: string;
  State: string;
  Status?: string;
  Ports?: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  Labels?: Record<string, string>;
  Created: number;
  Tty?: boolean;
  /** RFC 3339; written again on every start or restart. */
  StartedAt?: string;
}

export interface FakeDockerRequest {
  method: string;
  url: string;
}

/** A pipe path for this platform: a Windows named pipe, or a Unix socket elsewhere. */
export function fakeDockerPath(name = `cc-e2e-docker-${randomUUID().slice(0, 8)}`): {
  name: string;
  path: string;
} {
  return {
    name,
    path: process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`),
  };
}

/** One multiplexed log frame (no TTY): `[stream, 0, 0, 0, size:u32be]` + payload. */
export function logFrame(stream: 'stdout' | 'stderr', text: string | Buffer): Buffer {
  const payload = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  const header = Buffer.alloc(8);
  header[0] = stream === 'stdout' ? 1 : 2;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

export function timestampedLogs(text: string, start = Date.now()): string {
  const seconds = new Date(start).toISOString().slice(0, -1);
  return text
    .split('\n')
    .map((line, index) => (line ? `${seconds}${String(index + 1).padStart(6, '0')}Z ${line}` : ''))
    .join('\n');
}

export async function startFakeDocker(
  path: string,
  initial: FakeContainer[],
  options: {
    initialLogs?: Buffer;
    actionStatus?: number;
    stats?: unknown;
    statsDelayMs?: number;
    clockOffsetMs?: number;
    systemTime?: string;
  } = {},
) {
  let containers = [...initial];
  const requests: FakeDockerRequest[] = [];
  const logStreams = new Map<string, ServerResponse[]>();

  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push({ method: req.method ?? '', url });
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method === 'GET' && url === '/info') {
      return send(200, {
        SystemTime:
          options.systemTime ?? new Date(Date.now() + (options.clockOffsetMs ?? 0)).toISOString(),
        Name: 'test-engine',
      });
    }
    if (req.method === 'GET' && url === '/containers/json?all=1') {
      send(
        200,
        containers.map(({ Tty: _tty, ...rest }) => rest),
      );
      return;
    }
    const match = /^\/containers\/([a-f0-9]{64})\/([a-z]+)(\?.*)?$/.exec(url);
    const container = match && containers.find((c) => c.Id === match[1]);
    if (!match) return send(500, { message: 'unexpected endpoint' });
    if (!container) return send(404, { message: 'No such container' });
    const id = container.Id;
    const verb = match[2];
    if (req.method === 'GET' && verb === 'json') {
      return send(200, {
        Id: id,
        Name: `/${container.Names?.[0]?.replace(/^\//, '') ?? ''}`,
        Config: { Image: container.Image, Tty: container.Tty ?? false, Env: ['SECRET=never-read'] },
        State: { Status: container.State, StartedAt: container.StartedAt ?? '' },
      });
    }
    if (req.method === 'GET' && verb === 'stats' && match[3] === '?stream=false') {
      const sample = () =>
        send(
          200,
          options.stats ?? {
            id,
            cpu_stats: { cpu_usage: { total_usage: 150 }, system_cpu_usage: 2_000, online_cpus: 4 },
            precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1_000 },
            memory_stats: { usage: 80 * 1024 ** 2, stats: { inactive_file: 16 * 1024 ** 2 } },
          },
        );
      if (options.statsDelayMs) {
        const timer = setTimeout(sample, options.statsDelayMs);
        res.once('close', () => clearTimeout(timer));
      } else sample();
      return;
    }
    if (req.method === 'POST' && (verb === 'start' || verb === 'stop' || verb === 'restart')) {
      const status = options.actionStatus ?? 204;
      if (status === 204) {
        const next = verb === 'stop' ? 'exited' : 'running';
        const startedAt = verb === 'stop' ? container.StartedAt : new Date().toISOString();
        containers = containers.map((c) =>
          c.Id === id
            ? {
                ...c,
                State: next,
                Status: verb === 'stop' ? 'Exited (0)' : 'Up',
                StartedAt: startedAt,
              }
            : c,
        );
      }
      return send(status);
    }
    if (req.method === 'GET' && verb === 'logs') {
      res.writeHead(200, {
        'Content-Type': container.Tty
          ? 'application/vnd.docker.raw-stream'
          : 'application/vnd.docker.multiplexed-stream',
      });
      res.flushHeaders();
      if (options.initialLogs) res.write(options.initialLogs);
      logStreams.set(id, [...(logStreams.get(id) ?? []), res]);
      res.once('close', () =>
        logStreams.set(
          id,
          (logStreams.get(id) ?? []).filter((r) => r !== res),
        ),
      );
      return;
    }
    send(500, { message: 'unexpected endpoint' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });

  return {
    requests,
    /** Writes raw bytes to every open log stream of a container. */
    writeLogs(id: string, bytes: Buffer) {
      for (const res of logStreams.get(id) ?? []) res.write(bytes);
    },
    /** Ends the log streams of a container, as the Engine does when it stops. */
    endLogs(id: string) {
      for (const res of logStreams.get(id) ?? []) res.end();
    },
    openLogStreams(id: string) {
      return (logStreams.get(id) ?? []).length;
    },
    setContainers(next: FakeContainer[]) {
      containers = [...next];
    },
    close(): Promise<void> {
      for (const list of logStreams.values()) for (const res of list) res.destroy();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export type FakeDocker = Awaited<ReturnType<typeof startFakeDocker>>;

export const FAKE_WEB_ID = 'a'.repeat(64);
export const FAKE_DB_ID = 'b'.repeat(64);

export const FAKE_CONTAINERS: FakeContainer[] = [
  {
    Id: FAKE_WEB_ID,
    Names: ['/shop-web-1'],
    Image: 'node:22-alpine',
    State: 'running',
    Status: 'Up 3 minutes',
    Ports: [
      { IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 3000, Type: 'tcp' },
      { PrivatePort: 9229, Type: 'tcp' },
    ],
    Labels: { 'com.docker.compose.project': 'shop', 'secret.token': 'ghp_never-sent' },
    Created: 1_764_590_000,
    StartedAt: '2026-11-30T09:00:00.000000000Z',
  },
  {
    Id: FAKE_DB_ID,
    Names: ['/shop-db-1'],
    Image: 'postgres:17',
    State: 'exited',
    Status: 'Exited (0) 2 hours ago',
    Ports: [],
    Labels: { 'com.docker.compose.project': 'shop' },
    Created: 1_764_580_000,
    Tty: true,
  },
];
