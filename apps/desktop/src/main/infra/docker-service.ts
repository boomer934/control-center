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
import {
  DockerError,
  createLogDecoder,
  type DecodedDockerLogLine,
  type DockerEngine,
  type DockerInspect,
} from './docker';
import { createTerminalErrorScanner, type TerminalErrorScanner } from '../terminal/errors';
import type { ErrorDraft } from '@control-center/event-schema';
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
  scanLogs?: { cwd: string; report(container: DockerInspect, error: ErrorDraft, at: Date): void };
  /** Tests only: shorter waits than `ACTION_TIMING`. */
  timing?: Partial<typeof ACTION_TIMING>;
}

/** Subscriptions per window and in all. */
export const MAX_LOG_SUBSCRIPTIONS_PER_OWNER = 4;
export const MAX_LOG_SUBSCRIPTIONS = 16;
/** One push at most every this many ms per subscription. */
export const LOG_FLUSH_MS = 100;
export const ACTION_TIMING = {
  /** How long an action waits for the Engine's answer before telling the renderer `pending`. */
  answerMs: 30_000,
  /**
   * After a sent action lost its answer (pipe closed, hard timeout) the Engine may still be doing
   * it: the container is inspected every `pollMs` until it shows the action has taken effect (see
   * `hasTakenEffect`), or until `maxMs` since the POST. Only then can another action start. Time
   * alone proves nothing: a restart is stopped, then started, and in between it reads `exited`.
   */
  pollMs: 1000,
  maxMs: 300_000,
};
/** Container list calls one window may have open at once; more answer `busy`. */
export const MAX_LIST_CALLS_PER_OWNER = 2;
/** Lines kept per flush window; the rest of a burst is counted in `dropped`. */
export const LOG_LINES_PER_FLUSH = 200;

interface Subscription {
  owner: number;
  controller: AbortController;
}

interface ContainerLogScanner {
  scanner: TerminalErrorScanner;
  seen: LogPositions;
  viewers: number;
}

interface LogPosition {
  timestamp: string;
  index: number;
}

type LogPositions = Partial<Record<DockerLogLine['stream'], LogPosition>>;

const code = (error: unknown) => (error instanceof DockerError ? error.code : 'failed');
/** States in which the Engine is still moving the container. */
const TRANSIENT_STATES = new Set<string>(['restarting', 'removing']);
/** States a stop leaves behind (a stop on a paused container unpauses and kills it). */
const STOPPED_STATES = new Set<string>(['created', 'exited', 'dead']);

/**
 * Whether `now` shows that `action`, sent when the container read `before`, has finished. Only
 * evidence the action itself leaves counts:
 * - start: running, or a new start time (it started, then exited on its own);
 * - stop: a stopped state;
 * - restart: a new start time. Moby restarts by stopping then starting the container, so a stopped
 *   state is also what it shows halfway; only the start time written by the second half tells
 *   the two apart.
 */
export function hasTakenEffect(
  action: DockerAction,
  before: Pick<DockerInspect, 'startedAt'>,
  now: Pick<DockerInspect, 'state' | 'startedAt'>,
): boolean {
  if (TRANSIENT_STATES.has(now.state)) return false;
  const restarted = now.startedAt !== '' && now.startedAt !== before.startedAt;
  switch (action) {
    case 'start':
      return now.state === 'running' || restarted;
    case 'stop':
      return STOPPED_STATES.has(now.state);
    case 'restart':
      return restarted;
  }
}

export function createDockerService(options: DockerServiceOptions) {
  const { engine, settings, confirm, changed } = options;
  const timing = { ...ACTION_TIMING, ...options.timing };
  let revision = 0;
  let lastList = '';
  let acting = false;
  // Bumped when an action changes the containers: a list read started before that is stale.
  let generation = 0;
  // one Engine read at a time per generation: concurrent calls share it instead of opening a pipe
  let listing: { generation: number; result: Promise<DockerContainersResult> } | undefined;
  const listCalls = new Map<number, number>();
  const subscriptions = new Map<string, Subscription>();
  const logScanners = new Map<string, ContainerLogScanner>();

  function acquireLogScanner(container: DockerInspect): ContainerLogScanner | undefined {
    const config = options.scanLogs;
    if (!config) return undefined;
    let entry = logScanners.get(container.id);
    if (!entry) {
      entry = {
        scanner: createTerminalErrorScanner(
          config.cwd,
          (errors, at) => {
            for (const error of errors) config.report(container, error, at);
          },
          { origin: 'docker' },
        ),
        seen: {},
        viewers: 0,
      };
      logScanners.set(container.id, entry);
    }
    entry.viewers += 1;
    return entry;
  }

  const ownedBy = (owner: number) =>
    [...subscriptions.values()].filter((s) => s.owner === owner).length;

  async function containers(owner: number): Promise<DockerContainersResult> {
    const open = listCalls.get(owner) ?? 0;
    if (open >= MAX_LIST_CALLS_PER_OWNER) return { status: 'busy' };
    listCalls.set(owner, open + 1);
    try {
      let entry = listing;
      if (entry?.generation !== generation) {
        const fresh = { generation, result: readContainers(generation) };
        entry = listing = fresh;
        void fresh.result.finally(() => {
          if (listing === fresh) listing = undefined;
        });
      }
      return await entry.result;
    } finally {
      const left = (listCalls.get(owner) ?? 1) - 1;
      if (left > 0) listCalls.set(owner, left);
      else listCalls.delete(owner);
    }
  }

  /** An action changed the containers: older list reads are stale, the renderer reloads. */
  function containersChanged(): void {
    generation += 1;
    revision += 1;
    lastList = '';
    changed(revision);
  }

  async function readContainers(startedAt: number): Promise<DockerContainersResult> {
    // the revision this read belongs to, whatever happens to the list while it runs
    const base = revision;
    try {
      const list = await engine.list();
      // started before an action changed the list: it answers with the revision it started from,
      // lower than the one `changed` announced, so the renderer can tell it is stale and drop it
      if (startedAt !== generation) return { status: 'ok', revision: base, containers: list };
      // the whole payload: a rename, a new port or label is a change the renderer must see
      const shape = JSON.stringify(list);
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
      // read again right before the POST: the container may have been started, stopped or
      // restarted by someone else while the dialog was open, and the effect of this action is
      // judged against what it was when the action was sent, not when it was asked
      let before: DockerInspect;
      try {
        before = await engine.inspect(request.id, signal);
      } catch (error) {
        return signal.aborted ? 'cancelled' : code(error);
      }
      // the page that asked may have gone meanwhile
      if (signal.aborted) return 'cancelled';
      // whether `infra:changed` went out for this action
      let notified = false;
      const notify = () => {
        notified = true;
        containersChanged();
      };
      const sentAt = Date.now();
      let markLost: () => void = () => undefined;
      const lost = new Promise<'pending'>((resolve) => {
        markLost = () => resolve('pending');
      });
      const settled = engine.act(request.id, request.action).then(
        (): DockerActionResult => {
          notify();
          return 'done';
        },
        async (error: unknown): Promise<DockerActionResult> => {
          if (!(error instanceof DockerError && error.sent)) {
            // the Engine answered with an error: a restart may have stopped the container and
            // then failed to start it, so the list is read again; only a request that never
            // reached the Engine (no pipe) changed nothing
            if (code(error) !== 'unavailable') notify();
            return code(error);
          }
          // sent, then the answer was lost: the Engine may still be doing it (a slow restart
          // goes on after the client disconnects), so the container is watched until it settles
          markLost();
          await reconcile(request.id, request.action, before, sentAt);
          notify();
          return 'pending';
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), timing.answerMs);
      });
      const outcome = await Promise.race([settled, late, lost]);
      clearTimeout(timer);
      if (outcome === 'pending') {
        // no other action starts until the Engine answers or the container has settled; the
        // renderer was told `pending`, so whatever the end it hears `infra:changed`
        release = false;
        void settled.finally(() => {
          if (!notified) notify();
          acting = false;
        });
      }
      return outcome;
    } finally {
      if (release) acting = false;
    }
  }

  /** Waits until the container shows that an action whose answer was lost has taken effect. */
  async function reconcile(
    id: string,
    action: DockerAction,
    before: DockerInspect,
    sentAt: number,
  ): Promise<void> {
    while (Date.now() - sentAt < timing.maxMs) {
      await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
      try {
        if (hasTakenEffect(action, before, await engine.inspect(id))) return;
      } catch (error) {
        if (code(error) === 'not-found') return;
      }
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
    let openedAt: string | null = null;
    try {
      target = await engine.inspect(id, controller.signal);
      if (options.scanLogs) openedAt = await engine.systemTime(controller.signal).catch(() => null);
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

    const decoder = createLogDecoder(target.tty, true);
    const scanning = openedAt ? acquireLogScanner(target) : undefined;
    const decoded: LogPositions = {};
    let pending: Array<{ line: DockerLogLine; position?: LogPosition }> = [];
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
      const lines = pending.map(({ line }) => line);
      const update = { subscription, lines, dropped, ended: end };
      if (scanning) {
        let fresh = '';
        for (const {
          line: { stream, text },
          position,
        } of pending) {
          if (!position) continue;
          const previous = scanning.seen[stream];
          if (
            previous &&
            (position.timestamp < previous.timestamp ||
              (position.timestamp === previous.timestamp && position.index <= previous.index))
          )
            continue;
          scanning.seen[stream] = position;
          fresh += text + '\n';
        }
        if (fresh) scanning.scanner.push(fresh);
      }
      pending = [];
      dropped = 0;
      lastPushAt = Date.now();
      emit(update);
      if (end !== null) {
        subscriptions.delete(subscription);
        controller.abort();
      }
    };
    const add = (lines: DecodedDockerLogLine[]) => {
      for (const { stream, text, timestamp } of lines) {
        let position: LogPosition | undefined;
        // Ordinals distinguish lines the Engine stamps at the same instant, including identical
        // text. Count even lines dropped by the UI burst limit to keep parallel viewers aligned.
        if (scanning && openedAt && timestamp && timestamp > openedAt) {
          const previous = decoded[stream];
          if (!previous || timestamp >= previous.timestamp) {
            position = {
              timestamp,
              index: timestamp === previous?.timestamp ? previous.index + 1 : 0,
            };
            decoded[stream] = position;
          }
        }
        if (pending.length < LOG_LINES_PER_FLUSH)
          pending.push({ line: { stream, text }, ...(position ? { position } : {}) });
        else dropped += 1;
      }
      if (!timer && (pending.length > 0 || dropped > 0)) timer = setTimeout(flush, LOG_FLUSH_MS);
    };
    /** Drops whatever is still waiting: an unsubscribe or a closed window wants nothing more. */
    const discard = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (scanning && --scanning.viewers === 0) {
        scanning.scanner.flush();
        scanning.scanner.dispose();
        logScanners.delete(id);
      }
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
