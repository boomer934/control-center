import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerContainerSchema } from '@control-center/ipc-contract';
import {
  cleanLabel,
  cleanLogText,
  createDockerEngine,
  createLogDecoder,
  DockerError,
  MAX_LOG_FRAME,
  MAX_LOG_LINE,
  parseContainerList,
  readDockerStats,
} from './docker';
import {
  FAKE_CONTAINERS,
  FAKE_DB_ID,
  FAKE_WEB_ID,
  fakeDockerPath,
  logFrame,
  startFakeDocker,
  type FakeDocker,
} from './fake-docker';

let docker: FakeDocker | undefined;
afterEach(async () => {
  await docker?.close();
  docker = undefined;
});

async function start(options?: Parameters<typeof startFakeDocker>[2]) {
  const { path } = fakeDockerPath();
  docker = await startFakeDocker(path, FAKE_CONTAINERS, options);
  return { engine: createDockerEngine(path), docker, path };
}

describe('Docker Engine client', () => {
  it('reads only the Engine clock from the fixed info endpoint and preserves nanoseconds', async () => {
    const { engine, docker } = await start({ systemTime: '2026-12-02T18:00:00.1234567+01:00' });
    await expect(engine.systemTime(AbortSignal.timeout(4_000))).resolves.toBe(
      '2026-12-02T17:00:00.123456700Z',
    );
    expect(docker.requests).toEqual([{ method: 'GET', url: '/info' }]);
  });

  it('uses the fixed stats path and validates the id before any request', async () => {
    const { path, docker } = await start();
    const signal = AbortSignal.timeout(4_000);
    await expect(readDockerStats(path, FAKE_WEB_ID, signal)).resolves.toEqual({
      cpuPercent: 20,
      memoryBytes: 64 * 1024 ** 2,
    });
    await expect(readDockerStats(path, 'shop-web-1', signal)).rejects.toThrow();
    expect(docker.requests).toEqual([
      { method: 'GET', url: `/containers/${FAKE_WEB_ID}/stats?stream=false` },
    ]);
  });

  it('supports Windows CPU sampling and private working set, and drops a mismatched id', async () => {
    const { path } = await start({
      stats: {
        id: FAKE_WEB_ID,
        read: '2026-12-02T10:00:01.000Z',
        preread: '2026-12-02T10:00:00.000Z',
        num_procs: 4,
        cpu_stats: { cpu_usage: { total_usage: 5_000_000 } },
        precpu_stats: { cpu_usage: { total_usage: 1_000_000 } },
        memory_stats: { privateworkingset: 1024 },
      },
    });
    const signal = AbortSignal.timeout(4_000);
    await expect(readDockerStats(path, FAKE_WEB_ID, signal)).resolves.toEqual({
      cpuPercent: 10,
      memoryBytes: 1024,
    });
    await expect(readDockerStats(path, FAKE_DB_ID, signal)).resolves.toBeNull();
  });
  it('lists containers through the pipe, cleaned and valid for the contract', async () => {
    const { engine, docker } = await start();
    const list = await engine.list();
    expect(list.map((c) => [c.name, c.state, c.composeProject])).toEqual([
      ['shop-web-1', 'running', 'shop'],
      ['shop-db-1', 'exited', 'shop'],
    ]);
    expect(list[0]?.ports).toEqual([
      { privatePort: 3000, publicPort: 3000, ip: '0.0.0.0', type: 'tcp' },
      { privatePort: 9229, publicPort: null, ip: null, type: 'tcp' },
    ]);
    for (const container of list) expect(DockerContainerSchema.parse(container)).toEqual(container);
    // labels other than the Compose project never leave the main
    expect(JSON.stringify(list)).not.toContain('ghp_never-sent');
    expect(docker.requests).toEqual([{ method: 'GET', url: '/containers/json?all=1' }]);
  });

  it('reports a missing Engine as unavailable', async () => {
    const { path } = fakeDockerPath();
    await expect(createDockerEngine(path).list()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('inspects only the fields it needs and refuses an id that is not a full id', async () => {
    const { engine, docker } = await start();
    await expect(engine.inspect(FAKE_DB_ID)).resolves.toEqual({
      id: FAKE_DB_ID,
      name: 'shop-db-1',
      image: 'postgres:17',
      state: 'exited',
      startedAt: '',
      tty: true,
    });
    await expect(engine.inspect('c'.repeat(64))).rejects.toMatchObject({ code: 'not-found' });
    await expect(engine.inspect('../images/json')).rejects.toThrow();
    await expect(engine.act(`${FAKE_WEB_ID}/../../prune`, 'stop')).rejects.toThrow();
    expect(docker.requests.map((r) => r.url)).toEqual([
      `/containers/${FAKE_DB_ID}/json`,
      `/containers/${'c'.repeat(64)}/json`,
    ]);
  });

  it('runs start, stop and restart as POSTs with a fixed grace period', async () => {
    const { engine, docker } = await start();
    await engine.act(FAKE_WEB_ID, 'stop');
    await engine.act(FAKE_WEB_ID, 'start');
    await engine.act(FAKE_WEB_ID, 'restart');
    expect(docker.requests).toEqual([
      { method: 'POST', url: `/containers/${FAKE_WEB_ID}/stop?t=10` },
      { method: 'POST', url: `/containers/${FAKE_WEB_ID}/start` },
      { method: 'POST', url: `/containers/${FAKE_WEB_ID}/restart?t=10` },
    ]);
  });

  it('treats 304 as done and other statuses as failures', async () => {
    const already = await start({ actionStatus: 304 });
    await expect(already.engine.act(FAKE_WEB_ID, 'start')).resolves.toBeUndefined();
    await already.docker.close();
    docker = undefined;
    const broken = await start({ actionStatus: 500 });
    await expect(broken.engine.act(FAKE_WEB_ID, 'start')).rejects.toMatchObject({
      code: 'failed',
    });
  });
});

describe('Docker Engine transport', () => {
  let raw: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (raw ? raw.close(() => resolve()) : resolve()));
    raw = undefined;
  });

  /** Something on the pipe that answers each request with these raw bytes and keeps going. */
  async function rawPipe(answer: string, then: 'keep' | 'end') {
    const { path } = fakeDockerPath();
    raw = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        socket.write(answer);
        if (then === 'end') socket.end();
      });
    });
    await new Promise<void>((resolve) => raw?.listen(path, resolve));
    return createDockerEngine(path);
  }

  it('settles a request answered with a protocol switch instead of hanging', async () => {
    const engine = await rawPipe(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: tcp\r\nConnection: Upgrade\r\n\r\n',
      'keep',
    );
    await expect(engine.act(FAKE_WEB_ID, 'restart')).rejects.toMatchObject({ code: 'failed' });
    await expect(engine.list()).rejects.toBeInstanceOf(DockerError);
  });

  it('rejects a body cut before its end', async () => {
    const engine = await rawPipe(
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n[{"Id"',
      'end',
    );
    await expect(engine.list()).rejects.toBeInstanceOf(DockerError);
  });

  it('marks a request lost after it was sent, and one refused before, apart', async () => {
    const { path } = fakeDockerPath();
    raw = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.destroy());
    });
    await new Promise<void>((resolve) => raw?.listen(path, resolve));
    await expect(createDockerEngine(path).act(FAKE_WEB_ID, 'restart')).rejects.toMatchObject({
      code: 'unavailable',
      sent: true,
    });
    await expect(
      createDockerEngine(fakeDockerPath().path).act(FAKE_WEB_ID, 'restart'),
    ).rejects.toMatchObject({ code: 'unavailable', sent: false });
  });

  it('refuses a JSON answer over 1 MiB', async () => {
    const body = `[${'"x",'.repeat(300_000)}"x"]`;
    const engine = await rawPipe(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      'end',
    );
    await expect(engine.list()).rejects.toMatchObject({ code: 'failed' });
  });

  it('settles a request closed before any answer', async () => {
    const engine = await rawPipe('', 'end');
    await expect(engine.list()).rejects.toBeInstanceOf(DockerError);
  });
});

describe('parseContainerList', () => {
  it('drops entries outside the schema instead of the whole list', () => {
    const list = parseContainerList([
      { Id: FAKE_WEB_ID, Names: ['/ok'], Image: 'x', State: 'running', Created: 1 },
      { Id: 'short', Names: ['/bad-id'], Image: 'x', State: 'running', Created: 1 },
      { Id: FAKE_DB_ID, Names: ['/odd'], Image: 'x', State: 'hibernating', Created: 1 },
      'not an object',
    ]);
    expect(list.map((c) => c.name)).toEqual(['ok']);
    expect(() => parseContainerList({ message: 'nope' })).toThrow(DockerError);
  });

  it('cleans names, images and statuses', () => {
    const [container] = parseContainerList([
      {
        Id: FAKE_WEB_ID,
        Names: ['/web\u001b[31m\nevil'],
        Image: 'C:\\Users\\someone\\images\\app',
        State: 'running',
        Status: 'Up\u0007 token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
        Created: 1,
      },
    ]);
    expect(container?.name).toBe('web evil');
    expect(container?.image).toBe('~\\images\\app');
    expect(container?.status).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(cleanLabel('a'.repeat(400))).toHaveLength(256);
  });
});

describe('log decoder', () => {
  it('splits multiplexed frames into lines per stream, across chunk boundaries', () => {
    const decoder = createLogDecoder(false);
    const bytes = Buffer.concat([
      logFrame('stdout', 'ready on :3000\nhalf'),
      logFrame('stderr', 'Error: boom\r\n'),
      logFrame('stdout', ' line\n'),
    ]);
    const lines = [];
    for (let i = 0; i < bytes.length; i += 3) lines.push(...decoder.push(bytes.subarray(i, i + 3)));
    expect(lines).toEqual([
      { stream: 'stdout', text: 'ready on :3000' },
      { stream: 'stderr', text: 'Error: boom' },
      { stream: 'stdout', text: 'half line' },
    ]);
  });

  it('decodes UTF-8 split across frames and keeps the last line at the end', () => {
    const decoder = createLogDecoder(false);
    const euro = Buffer.from('€', 'utf8');
    const lines = [
      ...decoder.push(logFrame('stdout', euro.subarray(0, 1))),
      ...decoder.push(logFrame('stdout', Buffer.concat([euro.subarray(1), Buffer.from(' ok')]))),
    ];
    expect(lines).toEqual([]);
    expect(decoder.end()).toEqual([{ stream: 'stdout', text: '€ ok' }]);
  });

  it('reads a TTY stream as raw stdout', () => {
    const decoder = createLogDecoder(true);
    expect(decoder.push(Buffer.from('\u001b[32mgreen\u001b[0m\r\nnext\n'))).toEqual([
      { stream: 'stdout', text: 'green' },
      { stream: 'stdout', text: 'next' },
    ]);
  });

  it('cuts a line longer than the limit and skips the rest of it', () => {
    const decoder = createLogDecoder(true);
    const lines = [
      ...decoder.push(Buffer.from('x'.repeat(MAX_LOG_LINE + 10))),
      ...decoder.push(Buffer.from('y'.repeat(100))),
      ...decoder.push(Buffer.from('\nafter\n')),
    ];
    expect(lines.map((l) => l.text.length)).toEqual([MAX_LOG_LINE, 5]);
  });

  it('refuses an unknown frame type', () => {
    const frame = logFrame('stdout', 'x');
    frame[0] = 7;
    expect(() => createLogDecoder(false).push(frame)).toThrow(DockerError);
  });

  it('refuses a frame with non-zero reserved bytes or an oversized length', () => {
    for (const byte of [1, 2, 3]) {
      const frame = logFrame('stdout', 'x\n');
      frame[byte] = 1;
      expect(() => createLogDecoder(false).push(frame)).toThrow(DockerError);
    }
    const header = Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]);
    header.writeUInt32BE(MAX_LOG_FRAME + 1, 4);
    expect(() => createLogDecoder(false).push(header)).toThrow(DockerError);
    header.writeUInt32BE(MAX_LOG_FRAME, 4);
    expect(createLogDecoder(false).push(header)).toEqual([]);
  });

  it('fails at the end of a stream cut inside a header or a payload, without a partial line', () => {
    const frame = logFrame('stdout', 'complete\npartial line');
    const inPayload = createLogDecoder(false);
    expect(inPayload.push(frame.subarray(0, frame.length - 3))).toEqual([
      { stream: 'stdout', text: 'complete' },
    ]);
    expect(() => inPayload.end()).toThrow(DockerError);

    const inHeader = createLogDecoder(false);
    inHeader.push(Buffer.concat([logFrame('stdout', 'a\n'), frame.subarray(0, 5)]));
    expect(() => inHeader.end()).toThrow(DockerError);

    const tty = createLogDecoder(true);
    tty.push(Buffer.from('no newline'));
    expect(tty.end()).toEqual([{ stream: 'stdout', text: 'no newline' }]);
  });

  it('removes escape sequences and control characters but keeps tabs', () => {
    expect(cleanLogText('a\tb\u0000c\u001b]0;title\u0007d\u202ee')).toBe('a\tbcde');
  });
});
