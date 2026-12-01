// What the `infra` Docker channels do (phase 6.0, ADR 0024), kept out of ipc.ts so it can be
// tested against a simulated Engine on a local pipe.
//
// - the container list answers `unavailable` when no Engine is there: an empty state, not an error;
// - an action runs only if Settings › Infra allows it, after a native confirmation every time, one
//   at a time; the setting is read again after the dialog;
// - a log subscription belongs to one window, is bounded in number and in lines per second, and
//   ends when the window closes or navigates away.
import { randomUUID } from 'node:crypto';
import type {
  DockerAction,
  DockerActionRequest,
  DockerActionResult,
  DockerContainersResult,
  DockerLogLine,
  DockerLogsSubscribeResult,
  DockerLogsUpdate,
} from '@control-center/ipc-contract';
import { DockerError, createLogDecoder, type DockerEngine, type DockerInspect } from './docker';
import type { InfraSettingsStore } from './settings';

export interface ContainerActionRequest {
  action: DockerAction;
  name: string;
  image: string;
  state: DockerInspect['state'];
}

export interface DockerServiceOptions {
  engine: DockerEngine;
  settings: Pick<InfraSettingsStore, 'get'>;
  /** The native dialog of the owner window; false when refused or when the window is gone. */
  confirm(owner: number, request: ContainerActionRequest): Promise<boolean>;
  /** The container list changed (after an action): the renderer reloads it. */
  changed(revision: number): void;
}

/** Subscriptions per window and in all. */
export const MAX_LOG_SUBSCRIPTIONS_PER_OWNER = 4;
export const MAX_LOG_SUBSCRIPTIONS = 16;
/** One push at most every this many ms per subscription. */
export const LOG_FLUSH_MS = 100;
/** Lines kept per flush window; the rest of a burst is counted in `dropped`. */
export const LOG_LINES_PER_FLUSH = 200;

interface Subscription {
  owner: number;
  controller: AbortController;
}

const code = (error: unknown) => (error instanceof DockerError ? error.code : 'failed');

export function createDockerService(options: DockerServiceOptions) {
  const { engine, settings, confirm, changed } = options;
  let revision = 0;
  let lastList = '';
  let acting = false;
  const subscriptions = new Map<string, Subscription>();

  const ownedBy = (owner: number) =>
    [...subscriptions.values()].filter((s) => s.owner === owner).length;

  async function containers(): Promise<DockerContainersResult> {
    try {
      const list = await engine.list();
      const shape = JSON.stringify(list.map((c) => [c.id, c.state, c.status]));
      if (shape !== lastList) {
        lastList = shape;
        revision += 1;
      }
      return { status: 'ok', revision, containers: list };
    } catch {
      // not installed, not running, or answering something else: the panel shows its empty state
      return { status: 'unavailable' };
    }
  }

  async function action(owner: number, request: DockerActionRequest): Promise<DockerActionResult> {
    if (!(await settings.get()).allowContainerActions) return 'disabled';
    if (acting) return 'busy';
    acting = true;
    try {
      let target: DockerInspect;
      try {
        target = await engine.inspect(request.id);
      } catch (error) {
        return code(error);
      }
      const { name, image, state } = target;
      if (!(await confirm(owner, { action: request.action, name, image, state })))
        return 'cancelled';
      // the setting may have been turned off while the dialog was open
      if (!(await settings.get()).allowContainerActions) return 'disabled';
      try {
        await engine.act(request.id, request.action);
      } catch (error) {
        return code(error);
      }
      revision += 1;
      lastList = '';
      changed(revision);
      return 'done';
    } finally {
      acting = false;
    }
  }

  async function subscribeLogs(
    owner: number,
    id: string,
    emit: (update: DockerLogsUpdate) => void,
  ): Promise<DockerLogsSubscribeResult> {
    if (
      subscriptions.size >= MAX_LOG_SUBSCRIPTIONS ||
      ownedBy(owner) >= MAX_LOG_SUBSCRIPTIONS_PER_OWNER
    )
      return 'limit';
    const subscription = randomUUID();
    const controller = new AbortController();
    // reserved before the first await, so the limits hold for concurrent calls
    subscriptions.set(subscription, { owner, controller });
    let target: DockerInspect;
    let stream: Awaited<ReturnType<DockerEngine['logs']>>;
    try {
      target = await engine.inspect(id, controller.signal);
      stream = await engine.logs(id, controller.signal);
    } catch (error) {
      subscriptions.delete(subscription);
      controller.abort();
      const reason = code(error);
      return reason === 'not-found' ? 'not-found' : 'unavailable';
    }
    if (controller.signal.aborted) {
      stream.destroy();
      return 'unavailable';
    }

    const decoder = createLogDecoder(target.tty);
    let pending: DockerLogLine[] = [];
    let dropped = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;

    const flush = (end: DockerLogsUpdate['ended'] = null) => {
      timer = undefined;
      if (pending.length === 0 && dropped === 0 && end === null) return;
      const update = { subscription, lines: pending, dropped, ended: end };
      pending = [];
      dropped = 0;
      emit(update);
    };
    const add = (lines: DockerLogLine[]) => {
      for (const line of lines) {
        if (pending.length < LOG_LINES_PER_FLUSH) pending.push(line);
        else dropped += 1;
      }
      if (!timer && (pending.length > 0 || dropped > 0)) timer = setTimeout(flush, LOG_FLUSH_MS);
    };
    const finish = (reason: NonNullable<DockerLogsUpdate['ended']>) => {
      if (ended) return;
      ended = true;
      if (timer) clearTimeout(timer);
      subscriptions.delete(subscription);
      stream.destroy();
      // an unsubscribe or a closed window wants nothing more
      if (controller.signal.aborted) return;
      controller.abort();
      flush(reason);
    };

    stream.on('data', (chunk: Buffer) => {
      if (ended) return;
      try {
        add(decoder.push(chunk));
      } catch {
        finish('failed');
      }
    });
    stream.once('end', () => {
      if (ended) return;
      add(decoder.end());
      finish('stopped');
    });
    stream.once('error', () => finish(controller.signal.aborted ? 'stopped' : 'unavailable'));
    stream.once('close', () => finish('stopped'));
    controller.signal.addEventListener('abort', () => finish('stopped'), { once: true });
    return { subscription };
  }

  function unsubscribeLogs(owner: number, subscription: string): boolean {
    const entry = subscriptions.get(subscription);
    if (!entry || entry.owner !== owner) return false;
    entry.controller.abort();
    subscriptions.delete(subscription);
    return true;
  }

  function closeOwner(owner: number): void {
    for (const [id, entry] of subscriptions) {
      if (entry.owner !== owner) continue;
      entry.controller.abort();
      subscriptions.delete(id);
    }
  }

  function dispose(): void {
    for (const entry of subscriptions.values()) entry.controller.abort();
    subscriptions.clear();
  }

  return { containers, action, subscribeLogs, unsubscribeLogs, closeOwner, dispose };
}

export type DockerService = ReturnType<typeof createDockerService>;
