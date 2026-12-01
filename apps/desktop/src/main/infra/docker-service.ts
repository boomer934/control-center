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
  /**
   * The native dialog of the owner window; false when refused, when the window is gone or when
   * `signal` aborts (the page that asked closed, reloaded or navigated away).
   */
  confirm(owner: number, request: ContainerActionRequest, signal: AbortSignal): Promise<boolean>;
  /** The container list changed (after an action): the renderer reloads it. */
  changed(revision: number): void;
  /** Tests only: how long an action waits for the Engine before answering `pending`. */
  answerMs?: number;
}

/** Subscriptions per window and in all. */
export const MAX_LOG_SUBSCRIPTIONS_PER_OWNER = 4;
export const MAX_LOG_SUBSCRIPTIONS = 16;
/** One push at most every this many ms per subscription. */
export const LOG_FLUSH_MS = 100;
/** How long an action waits for the Engine's answer before telling the renderer `pending`. */
export const ACTION_ANSWER_MS = 30_000;
/** Lines kept per flush window; the rest of a burst is counted in `dropped`. */
export const LOG_LINES_PER_FLUSH = 200;

interface Subscription {
  owner: number;
  controller: AbortController;
}

const code = (error: unknown) => (error instanceof DockerError ? error.code : 'failed');

export function createDockerService(options: DockerServiceOptions) {
  const { engine, settings, confirm, changed, answerMs = ACTION_ANSWER_MS } = options;
  let revision = 0;
  let lastList = '';
  let acting = false;
  // one Engine read at a time: concurrent calls share it instead of opening a pipe each
  let listing: Promise<DockerContainersResult> | undefined;
  const subscriptions = new Map<string, Subscription>();

  const ownedBy = (owner: number) =>
    [...subscriptions.values()].filter((s) => s.owner === owner).length;

  function containers(): Promise<DockerContainersResult> {
    listing ??= readContainers().finally(() => {
      listing = undefined;
    });
    return listing;
  }

  async function readContainers(): Promise<DockerContainersResult> {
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

  async function action(
    owner: number,
    request: DockerActionRequest,
    signal: AbortSignal,
  ): Promise<DockerActionResult> {
    if (!(await settings.get()).allowContainerActions) return 'disabled';
    if (acting) return 'busy';
    acting = true;
    // released here, unless the Engine is still working on a sent action (`pending` below)
    let release = true;
    try {
      let target: DockerInspect;
      try {
        target = await engine.inspect(request.id, signal);
      } catch (error) {
        return signal.aborted ? 'cancelled' : code(error);
      }
      const { name, image, state } = target;
      const yes = await confirm(owner, { action: request.action, name, image, state }, signal);
      if (!yes || signal.aborted) return 'cancelled';
      // the setting may have been turned off while the dialog was open
      if (!(await settings.get()).allowContainerActions) return 'disabled';
      // the page that asked may have gone while the setting was read
      if (signal.aborted) return 'cancelled';
      const settled = engine.act(request.id, request.action).then(
        () => {
          revision += 1;
          lastList = '';
          changed(revision);
          return 'done' as const;
        },
        (error: unknown) => code(error),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), answerMs);
      });
      const outcome = await Promise.race([settled, late]);
      clearTimeout(timer);
      if (outcome === 'pending') {
        // The Engine keeps going after the client gives up (a slow restart): no other action
        // starts until it answers, or until the transport's hard limit drops the request.
        release = false;
        void settled.finally(() => {
          acting = false;
        });
      }
      return outcome;
    } finally {
      if (release) acting = false;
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
    let lastPushAt: number | undefined;
    // the stream is over; `endReason` rides on the last push, which keeps the push interval too
    let ended = false;
    let endReason: NonNullable<DockerLogsUpdate['ended']> | undefined;

    const flush = () => {
      timer = undefined;
      const end = endReason ?? null;
      if (pending.length === 0 && dropped === 0 && end === null) return;
      const update = { subscription, lines: pending, dropped, ended: end };
      pending = [];
      dropped = 0;
      lastPushAt = Date.now();
      emit(update);
      if (end !== null) {
        subscriptions.delete(subscription);
        controller.abort();
      }
    };
    const add = (lines: DockerLogLine[]) => {
      for (const line of lines) {
        if (pending.length < LOG_LINES_PER_FLUSH) pending.push(line);
        else dropped += 1;
      }
      if (!timer && (pending.length > 0 || dropped > 0)) timer = setTimeout(flush, LOG_FLUSH_MS);
    };
    /** Drops whatever is still waiting: an unsubscribe or a closed window wants nothing more. */
    const discard = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      subscriptions.delete(subscription);
    };
    const finish = (reason: NonNullable<DockerLogsUpdate['ended']>) => {
      if (ended) return;
      ended = true;
      stream.destroy();
      if (controller.signal.aborted) return discard();
      endReason = reason;
      // a push already waiting carries the end; otherwise the end waits out the interval
      if (timer) return;
      const wait = lastPushAt === undefined ? 0 : lastPushAt + LOG_FLUSH_MS - Date.now();
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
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
      try {
        add(decoder.end());
      } catch {
        // cut inside a frame: what came before is kept, the end says something went wrong
        return finish('failed');
      }
      finish('stopped');
    });
    stream.once('error', () => finish(controller.signal.aborted ? 'stopped' : 'unavailable'));
    stream.once('close', () => finish('stopped'));
    controller.signal.addEventListener('abort', () => (ended ? discard() : finish('stopped')), {
      once: true,
    });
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
