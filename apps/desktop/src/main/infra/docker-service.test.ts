import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DockerContainer,
  DockerLogsUpdate,
  InfraSettings,
} from '@control-center/ipc-contract';
import { createDockerEngine, DockerError, type DockerEngine, type DockerInspect } from './docker';
import {
  createDockerService,
  LOG_FLUSH_MS,
  MAX_LIST_CALLS_PER_OWNER,
  LOG_LINES_PER_FLUSH,
  MAX_LOG_SUBSCRIPTIONS_PER_OWNER,
  hasTakenEffect,
  type ContainerActionRequest,
} from './docker-service';
import {
  FAKE_CONTAINERS,
  FAKE_DB_ID,
  FAKE_WEB_ID,
  fakeDockerPath,
  logFrame,
  startFakeDocker,
  timestampedLogs,
  type FakeDocker,
} from './fake-docker';

let docker: FakeDocker | undefined;
const services: Array<ReturnType<typeof createDockerService>> = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.dispose();
  await docker?.close();
  docker = undefined;
});

const OWNER = 7;
/** The signal of a page that stays open. */
const live = new AbortController().signal;

async function setup(
  options: {
    allow?: boolean;
    confirm?: (
      owner: number,
      request: ContainerActionRequest,
      signal: AbortSignal,
    ) => Promise<boolean>;
    running?: boolean;
    initialLogs?: Buffer;
    scanLogs?: Parameters<typeof createDockerService>[0]['scanLogs'];
    clockOffsetMs?: number;
    systemTime?: string;
  } = {},
) {
  const { path } = fakeDockerPath();
  if (options.running !== false) docker = await startFakeDocker(path, FAKE_CONTAINERS, options);
  const settings: InfraSettings = { allowContainerActions: options.allow ?? false };
  const confirm = vi.fn(options.confirm ?? (async () => true));
  const changed = vi.fn();
  const service = createDockerService({
    engine: createDockerEngine(path),
    settings: { get: async () => settings },
    confirm,
    changed,
    ...(options.scanLogs ? { scanLogs: options.scanLogs } : {}),
  });
  services.push(service);
  return { service, settings, confirm, changed, docker };
}

function collect() {
  const updates: DockerLogsUpdate[] = [];
  return { updates, emit: (update: DockerLogsUpdate) => updates.push(update) };
}

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true));

it.each([-40_000, 40_000])(
  'uses the Engine clock at %d ms skew and scans equal timestamps once across viewers',
  async (clockOffsetMs) => {
    const report = vi.fn();
    const history = 'Error: historical error\n    at main (/srv/history.js:1:2)\n';
    const { service, docker } = await setup({
      clockOffsetMs,
      initialLogs: logFrame('stderr', timestampedLogs(history, Date.now() + clockOffsetMs - 5_000)),
      scanLogs: { cwd: process.cwd(), report },
    });
    const first = collect();
    const second = collect();
    const one = await service.subscribeLogs(OWNER, FAKE_WEB_ID, first.emit);
    const two = await service.subscribeLogs(OWNER + 1, FAKE_WEB_ID, second.emit);
    if (typeof one === 'string' || typeof two === 'string')
      throw new Error('Expected both streams');
    const timestamp = new Date(Date.now() + clockOffsetMs).toISOString().replace('Z', '000001Z');
    const text = ['Starting worker', 'Error: container scan', '    at main (/srv/app.js:1:2)'];
    docker?.writeLogs(
      FAKE_WEB_ID,
      logFrame('stderr', text.map((line) => `${timestamp} ${line}\n`).join('')),
    );
    const output = (view: ReturnType<typeof collect>) =>
      view.updates.flatMap(({ lines }) => lines.map(({ text }) => text));
    await until(() => output(first).length === 5 && output(second).length === 5);
    expect(report).not.toHaveBeenCalled();
    expect(output(first)).toEqual([...history.trimEnd().split('\n'), ...text]);
    service.unsubscribeLogs(OWNER, one.subscription);
    service.unsubscribeLogs(OWNER + 1, two.subscription);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ id: FAKE_WEB_ID, name: 'shop-web-1' }),
      expect.objectContaining({
        origin: 'docker',
        message: 'Error: container scan',
        frames: [expect.objectContaining({ line: 1, column: 2 })],
      }),
      expect.any(Date),
    );
  },
);

it('still streams logs when the Engine cannot provide a valid clock', async () => {
  const report = vi.fn();
  const { service, docker } = await setup({
    systemTime: 'unavailable',
    scanLogs: { cwd: process.cwd(), report },
  });
  const view = collect();
  const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, view.emit);
  if (typeof result === 'string') throw new Error('Expected a log stream');
  docker?.writeLogs(FAKE_WEB_ID, logFrame('stderr', timestampedLogs('Error: container scan\n')));
  await until(() => view.updates.length === 1);
  expect(view.updates[0]?.lines).toEqual([{ stream: 'stderr', text: 'Error: container scan' }]);
  service.unsubscribeLogs(OWNER, result.subscription);
  expect(report).not.toHaveBeenCalled();
});

describe('container list', () => {
  it('answers unavailable, not an error, when no Engine is there', async () => {
    const { service } = await setup({ running: false });
    await expect(service.containers(OWNER)).resolves.toEqual({ status: 'unavailable' });
  });

  it('shares one Engine read between concurrent calls', async () => {
    const { service, docker } = await setup();
    const answers = await Promise.all([
      service.containers(OWNER),
      service.containers(OWNER + 1),
      service.containers(OWNER + 2),
    ]);
    expect(new Set(answers).size).toBe(1);
    expect(docker?.requests.filter((r) => r.url === '/containers/json?all=1')).toHaveLength(1);
    await service.containers(OWNER);
    expect(docker?.requests.filter((r) => r.url === '/containers/json?all=1')).toHaveLength(2);
  });

  it('bumps the revision only when the list changes', async () => {
    const { service, docker } = await setup();
    const first = await service.containers(OWNER);
    const again = await service.containers(OWNER);
    expect(first).toMatchObject({ status: 'ok', revision: 1 });
    expect(again).toMatchObject({ status: 'ok', revision: 1 });
    docker?.setContainers(FAKE_CONTAINERS.slice(0, 1));
    await expect(service.containers(OWNER)).resolves.toMatchObject({ revision: 2 });
    // same ids, states and statuses: only the name changed
    docker?.setContainers(
      FAKE_CONTAINERS.slice(0, 1).map((c) => ({ ...c, Names: ['/shop-web-renamed'] })),
    );
    await expect(service.containers(OWNER)).resolves.toMatchObject({
      revision: 3,
      containers: [{ name: 'shop-web-renamed' }],
    });
  });
});

describe('container actions', () => {
  it('are refused while Settings › Infra keeps them off, without touching the Engine', async () => {
    const { service, confirm, docker } = await setup();
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'disabled',
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(docker?.requests).toEqual([]);
  });

  it('ask the owner window every time and run only after a yes', async () => {
    const answers = [false, true];
    const { service, confirm, changed, docker } = await setup({
      allow: true,
      confirm: async () => answers.shift() ?? false,
    });
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'cancelled',
    );
    expect(docker?.requests.some((r) => r.method === 'POST')).toBe(false);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'done',
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenLastCalledWith(
      OWNER,
      { action: 'stop', name: 'shop-web-1', image: 'node:22-alpine', state: 'running' },
      live,
    );
    expect(docker?.requests.filter((r) => r.method === 'POST')).toEqual([
      { method: 'POST', url: `/containers/${FAKE_WEB_ID}/stop?t=10` },
    ]);
    expect(changed).toHaveBeenCalledOnce();
    await expect(service.containers(OWNER)).resolves.toMatchObject({
      containers: [expect.objectContaining({ state: 'exited' }), expect.anything()],
    });
  });

  it('read the setting again after the dialog', async () => {
    const holder: { settings?: InfraSettings } = {};
    const { service, settings, docker } = await setup({
      allow: true,
      confirm: async () => {
        if (holder.settings) holder.settings.allowContainerActions = false;
        return true;
      },
    });
    holder.settings = settings;
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'disabled',
    );
    expect(docker?.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('run one at a time', async () => {
    let release: ((value: boolean) => void) | undefined;
    const { service } = await setup({
      allow: true,
      confirm: () => new Promise<boolean>((resolve) => (release = resolve)),
    });
    const first = service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live);
    await until(() => release !== undefined);
    await expect(service.action(OWNER, { id: FAKE_DB_ID, action: 'start' }, live)).resolves.toBe(
      'busy',
    );
    release?.(false);
    await expect(first).resolves.toBe('cancelled');
  });

  it('cancel without a POST when the page that asked goes away during the dialog', async () => {
    const page = new AbortController();
    const { service, docker, confirm } = await setup({
      allow: true,
      // the yes arrives after the page went away: it must not count
      confirm: async () => {
        page.abort();
        return true;
      },
    });
    await expect(
      service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, page.signal),
    ).resolves.toBe('cancelled');
    expect(confirm).toHaveBeenCalledOnce();
    expect(docker?.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('do not open the dialog for a page that is already gone', async () => {
    const page = new AbortController();
    page.abort();
    const { service, docker, confirm } = await setup({ allow: true });
    await expect(
      service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, page.signal),
    ).resolves.toBe('cancelled');
    expect(confirm).not.toHaveBeenCalled();
    expect(docker?.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('answer pending when the Engine is slow and stay locked until it answers', async () => {
    let finish: (() => void) | undefined;
    const engine: DockerEngine = {
      list: async () => [],
      systemTime: async () => null,
      inspect: async (id) => ({
        id,
        name: 'slow',
        image: 'img',
        state: 'running',
        startedAt: '',
        tty: false,
      }),
      act: () => new Promise<void>((resolve) => (finish = resolve)),
      logs: () => Promise.reject(new Error('unused')),
    };
    const changed = vi.fn();
    const service = createDockerService({
      engine,
      settings: { get: async () => ({ allowContainerActions: true }) },
      confirm: async () => true,
      changed,
      timing: { answerMs: 10 },
    });
    services.push(service);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'pending',
    );
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'busy',
    );
    expect(changed).not.toHaveBeenCalled();
    finish?.();
    await until(() => changed.mock.calls.length === 1);
    await expect(service.action(OWNER, { id: FAKE_DB_ID, action: 'start' }, live)).resolves.toBe(
      'pending',
    );
  });

  it('report a missing container or Engine without a dialog', async () => {
    const { service, confirm } = await setup({ allow: true });
    await expect(
      service.action(OWNER, { id: 'c'.repeat(64), action: 'start' }, live),
    ).resolves.toBe('not-found');
    const gone = await setup({ allow: true, running: false });
    await expect(
      gone.service.action(OWNER, { id: FAKE_WEB_ID, action: 'start' }, live),
    ).resolves.toBe('unavailable');
    expect(confirm).not.toHaveBeenCalled();
    expect(gone.confirm).not.toHaveBeenCalled();
  });
});

const T0 = '2026-12-01T10:00:00.000000001Z';
const T1 = '2026-12-01T10:00:12.000000001Z';
const T2 = '2026-12-01T10:00:30.000000001Z';

/** A stub Engine whose answers the test releases one by one. */
function stubEngine() {
  const lists: Array<(value: DockerContainer[]) => void> = [];
  // what each inspect reads, in order; then the last one again (at first, running since T0)
  const states: Array<[DockerInspect['state'], string]> = [];
  let last: [DockerInspect['state'], string] = ['running', T0];
  let act: () => Promise<void> = async () => undefined;
  const engine: DockerEngine = {
    list: () => new Promise((resolve) => lists.push(resolve)),
    systemTime: async () => null,
    inspect: async (id) => {
      last = states.shift() ?? last;
      const [state, startedAt] = last;
      return { id, name: 'web', image: 'img', state, startedAt, tty: false };
    },
    act: () => act(),
    logs: () => Promise.reject(new Error('unused')),
  };
  const changed = vi.fn();
  const service = createDockerService({
    engine,
    settings: { get: async () => ({ allowContainerActions: true }) },
    confirm: async () => true,
    changed,
    timing: { answerMs: 1000, pollMs: 5, maxMs: 2000 },
  });
  services.push(service);
  return {
    service,
    changed,
    lists,
    states,
    setAct: (next: () => Promise<void>) => (act = next),
  };
}

const container = (state: DockerContainer['state']): DockerContainer => ({
  id: FAKE_WEB_ID,
  name: 'web',
  image: 'img',
  state,
  status: state,
  ports: [],
  composeProject: null,
  created: 1,
});

describe('container list limits', () => {
  it('answer busy beyond the open calls one window may have, not for another window', async () => {
    const { service, lists } = stubEngine();
    const open = Array.from({ length: MAX_LIST_CALLS_PER_OWNER }, () => service.containers(OWNER));
    await expect(service.containers(OWNER)).resolves.toEqual({ status: 'busy' });
    const other = service.containers(OWNER + 1);
    await until(() => lists.length === 1);
    lists[0]?.([]);
    await expect(Promise.all([...open, other])).resolves.toMatchObject([
      { status: 'ok' },
      { status: 'ok' },
      { status: 'ok' },
    ]);
    expect(lists).toHaveLength(1);
    // the slots are free again
    const again = service.containers(OWNER);
    await until(() => lists.length === 2);
    lists[1]?.([]);
    await expect(again).resolves.toMatchObject({ status: 'ok' });
  });

  it('read again after an action instead of sharing a read that started before it', async () => {
    const { service, lists, changed } = stubEngine();
    const before = service.containers(OWNER);
    await until(() => lists.length === 1);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'done',
    );
    expect(changed).toHaveBeenCalledWith(1);
    const after = service.containers(OWNER + 1);
    await until(() => lists.length === 2);
    lists[1]?.([container('exited')]);
    await expect(after).resolves.toMatchObject({
      status: 'ok',
      revision: 2,
      containers: [{ state: 'exited' }],
    });
    // the old read answers its own callers late, with the revision it started from: lower than
    // the one announced, so the renderer can drop it
    lists[0]?.([container('running')]);
    await expect(before).resolves.toMatchObject({
      revision: 0,
      containers: [{ state: 'running' }],
    });
    const next = service.containers(OWNER);
    await until(() => lists.length === 3);
    lists[2]?.([container('exited')]);
    await expect(next).resolves.toMatchObject({ revision: 2 });
  });
});

describe('container actions without an answer', () => {
  it('answer pending at once when the answer is lost after the POST, and stay locked until the restart has started again', async () => {
    const { service, changed, states, setAct } = stubEngine();
    // confirm-time inspect, then the reconciliation reads: still stopping, then stopped between
    // the two halves of the restart (as long as it likes), then started again
    const stopped = Array.from({ length: 20 }, (): [DockerInspect['state'], string] => [
      'exited',
      T0,
    ]);
    states.push(['running', T0], ['running', T0], ...stopped);
    setAct(() => Promise.reject(new DockerError('unavailable', 'pipe closed', true)));
    const started = Date.now();
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'pending',
    );
    expect(Date.now() - started).toBeLessThan(500);
    setAct(async () => undefined);
    // two (and more) settled-looking reads are not enough: the start half has not happened
    await until(() => states.length < 15);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'start' }, live)).resolves.toBe(
      'busy',
    );
    expect(changed).not.toHaveBeenCalled();
    await until(() => states.length === 0);
    states.push(['running', T1]);
    await until(() => changed.mock.calls.length === 1);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'start' }, live)).resolves.toBe(
      'done',
    );
  });

  it('judge the effect against the container as it was when the action was sent, not asked', async () => {
    const { service, changed, states, setAct } = stubEngine();
    // stopped when asked; started by someone else while the dialog was open
    states.push(['exited', T0], ['running', T1]);
    setAct(() => Promise.reject(new DockerError('unavailable', 'pipe closed', true)));
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'pending',
    );
    setAct(async () => undefined);
    // running since T1 is how it was before the restart, not its effect
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'start' }, live)).resolves.toBe(
      'busy',
    );
    expect(changed).not.toHaveBeenCalled();
    states.push(['running', T2]);
    await until(() => changed.mock.calls.length === 1);
  });

  it('announce a change when an error answer arrives after pending, and release the lock', async () => {
    const { service, changed, setAct } = stubEngine();
    let fail: (() => void) | undefined;
    setAct(
      () =>
        new Promise<void>((_, reject) => {
          fail = () => reject(new DockerError('failed', 'Docker action failed'));
        }),
    );
    // answerMs is 1000 in the stub
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'pending',
    );
    expect(changed).not.toHaveBeenCalled();
    fail?.();
    await until(() => changed.mock.calls.length === 1);
    setAct(async () => undefined);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'start' }, live)).resolves.toBe(
      'done',
    );
  });

  it('announce a change when the Engine answers an action with an error', async () => {
    const { service, changed, setAct } = stubEngine();
    setAct(() => Promise.reject(new DockerError('failed', 'Docker action failed')));
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'failed',
    );
    expect(changed).toHaveBeenCalledOnce();
  });

  it('release the lock after the longest wait when the action never shows its effect', async () => {
    const { service, changed, setAct } = stubEngine();
    setAct(() => Promise.reject(new DockerError('failed', 'timed out', true)));
    const started = Date.now();
    // every read: running since T0, as before the restart
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'restart' }, live)).resolves.toBe(
      'pending',
    );
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
  });

  it('release the lock at once when the request never reached the Engine', async () => {
    const { service, changed, setAct } = stubEngine();
    setAct(() => Promise.reject(new DockerError('unavailable', 'no pipe', false)));
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'unavailable',
    );
    setAct(async () => undefined);
    await expect(service.action(OWNER, { id: FAKE_WEB_ID, action: 'stop' }, live)).resolves.toBe(
      'done',
    );
    expect(changed).toHaveBeenCalledOnce();
  });
});

describe('the effect of an action', () => {
  const before = { startedAt: T0 };
  it.each([
    ['start', 'running', T0, true],
    ['start', 'exited', T1, true],
    ['start', 'exited', T0, false],
    ['stop', 'exited', T0, true],
    ['stop', 'dead', T0, true],
    ['stop', 'running', T0, false],
    ['stop', 'paused', T0, false],
    ['restart', 'exited', T0, false],
    ['restart', 'running', T0, false],
    ['restart', 'running', T1, true],
    ['restart', 'exited', T1, true],
    ['restart', 'restarting', T1, false],
    ['start', 'removing', T1, false],
  ] as const)('%s, then %s since %s: %s', (action, state, startedAt, expected) => {
    expect(hasTakenEffect(action, before, { state, startedAt })).toBe(expected);
  });

  it('does not take an empty start time for a new one', () => {
    expect(hasTakenEffect('restart', before, { state: 'running', startedAt: '' })).toBe(false);
  });
});

describe('log subscriptions', () => {
  it('push the tail and the new lines to the subscriber, then end when the container stops', async () => {
    const { service, docker } = await setup({ initialLogs: logFrame('stdout', 'booting\n') });
    const { updates, emit } = collect();
    const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, emit);
    if (typeof result === 'string') throw new Error(result);
    docker?.writeLogs(FAKE_WEB_ID, logFrame('stderr', 'Error: db down\n'));
    await until(() => updates.flatMap((u) => u.lines).length === 2);
    expect(updates.flatMap((u) => u.lines)).toEqual([
      { stream: 'stdout', text: 'booting' },
      { stream: 'stderr', text: 'Error: db down' },
    ]);
    expect(updates.every((u) => u.subscription === result.subscription)).toBe(true);
    expect(docker?.requests.at(-1)?.url).toBe(
      `/containers/${FAKE_WEB_ID}/logs?follow=1&stdout=1&stderr=1&tail=200&timestamps=1`,
    );
    docker?.endLogs(FAKE_WEB_ID);
    await until(() => updates.at(-1)?.ended === 'stopped');
    expect(service.unsubscribeLogs(OWNER, result.subscription)).toBe(false);
  });

  it('count the lines of a burst beyond the limit instead of pushing them', async () => {
    const { service, docker } = await setup();
    const { updates, emit } = collect();
    const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, emit);
    if (typeof result === 'string') throw new Error(result);
    const burst = Array.from({ length: LOG_LINES_PER_FLUSH + 50 }, (_, i) => `line ${i}\n`).join(
      '',
    );
    docker?.writeLogs(FAKE_WEB_ID, logFrame('stdout', burst));
    await until(() => updates.length > 0);
    expect(updates[0]?.lines).toHaveLength(LOG_LINES_PER_FLUSH);
    expect(updates[0]?.dropped).toBe(50);
  });

  it('belong to their window: another one cannot stop them, closing the window does', async () => {
    const { service, docker } = await setup();
    const { updates, emit } = collect();
    const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, emit);
    if (typeof result === 'string') throw new Error(result);
    await until(() => docker?.openLogStreams(FAKE_WEB_ID) === 1);
    expect(service.unsubscribeLogs(OWNER + 1, result.subscription)).toBe(false);
    service.closeOwner(OWNER);
    await until(() => docker?.openLogStreams(FAKE_WEB_ID) === 0);
    // an unsubscribed stream pushes nothing more, not even `ended`
    expect(updates).toEqual([]);
  });

  it('are limited per window', async () => {
    const { service } = await setup();
    for (let i = 0; i < MAX_LOG_SUBSCRIPTIONS_PER_OWNER; i += 1) {
      expect(await service.subscribeLogs(OWNER, FAKE_WEB_ID, () => undefined)).toHaveProperty(
        'subscription',
      );
    }
    await expect(service.subscribeLogs(OWNER, FAKE_WEB_ID, () => undefined)).resolves.toBe('limit');
    await expect(
      service.subscribeLogs(OWNER + 1, FAKE_WEB_ID, () => undefined),
    ).resolves.toHaveProperty('subscription');
  });

  it('answer not-found or unavailable without keeping a slot', async () => {
    const { service } = await setup();
    await expect(service.subscribeLogs(OWNER, 'c'.repeat(64), () => undefined)).resolves.toBe(
      'not-found',
    );
    const gone = await setup({ running: false });
    await expect(gone.service.subscribeLogs(OWNER, FAKE_WEB_ID, () => undefined)).resolves.toBe(
      'unavailable',
    );
    for (let i = 0; i < MAX_LOG_SUBSCRIPTIONS_PER_OWNER; i += 1) {
      expect(await service.subscribeLogs(OWNER, FAKE_WEB_ID, () => undefined)).toHaveProperty(
        'subscription',
      );
    }
  });

  it('end with unavailable when the Engine goes away', async () => {
    const { service, docker: engine } = await setup();
    const { updates, emit } = collect();
    const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, emit);
    if (typeof result === 'string') throw new Error(result);
    await engine?.close();
    docker = undefined;
    await until(() => updates.at(-1)?.ended != null);
    expect(['unavailable', 'stopped']).toContain(updates.at(-1)?.ended);
  });
});

/** A service on a stub Engine whose log stream is a PassThrough the test writes to. */
function stubLogs() {
  const stream = new PassThrough();
  const engine: DockerEngine = {
    list: async () => [],
    systemTime: async () => null,
    inspect: async (id) => ({
      id,
      name: 'web',
      image: 'img',
      state: 'running',
      startedAt: '',
      tty: false,
    }),
    act: async () => undefined,
    logs: async () => stream as unknown as IncomingMessage,
  };
  const service = createDockerService({
    engine,
    settings: { get: async () => ({ allowContainerActions: false }) },
    confirm: async () => false,
    changed: () => undefined,
  });
  services.push(service);
  return { service, stream };
}

const lines = (count: number, prefix = 'l') =>
  logFrame('stdout', Array.from({ length: count }, (_, i) => `${prefix}${i}\n`).join(''));

describe('log push timing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function subscribed() {
    const { service, stream } = stubLogs();
    const { updates, emit } = collect();
    const result = await service.subscribeLogs(OWNER, FAKE_WEB_ID, emit);
    if (typeof result === 'string') throw new Error(result);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    return { service, stream, updates, subscription: result.subscription };
  }
  const ended = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('keeps the interval for the last push when the stream ends right after a full one', async () => {
    const { stream, updates } = await subscribed();
    stream.write(lines(LOG_LINES_PER_FLUSH + 50));
    vi.advanceTimersByTime(LOG_FLUSH_MS);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ dropped: 50, ended: null });

    vi.advanceTimersByTime(10);
    stream.end();
    await ended();
    // the end alone also waits for the rest of the interval
    vi.advanceTimersByTime(LOG_FLUSH_MS - 11);
    expect(updates).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ lines: [], ended: 'stopped' });
  });

  it('carries the end on a push already waiting, at its time', async () => {
    const { stream, updates } = await subscribed();
    stream.write(lines(LOG_LINES_PER_FLUSH + 50));
    vi.advanceTimersByTime(LOG_FLUSH_MS);
    vi.advanceTimersByTime(10);
    stream.write(lines(3, 'tail'));
    stream.end();
    await ended();
    expect(updates).toHaveLength(1);
    // the new lines wait out their own interval, and the end rides on that push
    vi.advanceTimersByTime(LOG_FLUSH_MS - 1);
    expect(updates).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ dropped: 0, ended: 'stopped' });
    expect(updates[1]?.lines.map((l) => l.text)).toEqual(['tail0', 'tail1', 'tail2']);
  });

  it('pushes the end at once when nothing was pushed in the last interval', async () => {
    const { stream, updates } = await subscribed();
    stream.write(lines(1));
    vi.advanceTimersByTime(LOG_FLUSH_MS * 3);
    expect(updates).toHaveLength(1);
    stream.end();
    await ended();
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ lines: [], ended: 'stopped' });
  });

  it('drops a waiting last push when the window unsubscribes', async () => {
    const { service, stream, updates, subscription } = await subscribed();
    stream.write(lines(LOG_LINES_PER_FLUSH + 1));
    vi.advanceTimersByTime(LOG_FLUSH_MS);
    stream.write(lines(2));
    stream.end();
    await ended();
    expect(service.unsubscribeLogs(OWNER, subscription)).toBe(true);
    vi.advanceTimersByTime(LOG_FLUSH_MS * 2);
    expect(updates).toHaveLength(1);
  });

  it('drops a waiting last push when the window closes', async () => {
    const { service, stream, updates } = await subscribed();
    stream.write(lines(LOG_LINES_PER_FLUSH + 1));
    vi.advanceTimersByTime(LOG_FLUSH_MS);
    stream.end();
    await ended();
    service.closeOwner(OWNER);
    vi.advanceTimersByTime(LOG_FLUSH_MS * 2);
    expect(updates).toHaveLength(1);
  });

  it('ends as failed, keeping the lines before, when the stream is cut inside a frame', async () => {
    const { stream, updates } = await subscribed();
    const frame = lines(2);
    // the second frame stops after one byte of payload, before any newline
    stream.write(Buffer.concat([frame, frame.subarray(0, 9)]));
    stream.end();
    await ended();
    vi.advanceTimersByTime(LOG_FLUSH_MS);
    expect(updates.at(-1)?.ended).toBe('failed');
    expect(updates.flatMap((u) => u.lines).map((l) => l.text)).toEqual(['l0', 'l1']);
  });
});
