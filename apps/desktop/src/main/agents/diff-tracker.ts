// Which session changed which file, turn by turn (phase 5i.1, ADR 0025), across providers.
//
// Every turn of a session in a Git worktree starts from a baseline (the first turn's checkpoint or
// a turn baseline, see git/service.ts). The files the turn writes (`file.written`) get a diff from
// that baseline to their contents now. That diff belongs to the session only while no other
// session wrote the same file in the same worktree after the baseline: otherwise it mixes the
// changes of more than one session and is announced with `attributable: false`, to the session
// whose earlier diff it spoils too. Writes the app cannot see (a shell command, the user's editor)
// are not counted: the diff shows them, the attribution cannot know them.
//
// Turns of one worktree exclude each other (5g.1), so another session's write always falls
// between two turns of this one, never inside a turn.
import { join } from 'node:path';
import type { AgentEvent, AppEventDraft } from '@control-center/event-schema';
import type { TurnBaseline } from '../git/service';

/** Finished turns remembered per session: older ones lose their diffs. */
export const TURNS_PER_SESSION = 50;
/** Writes remembered per file of a worktree. */
const WRITES_PER_FILE = 16;
/** Files remembered per worktree; the oldest go first. */
const FILES_PER_WORKTREE = 5000;

interface Turn {
  baseline: TurnBaseline | null;
  /** Logical time the turn started: writes at or after it are inside its window. */
  at: number;
  /** Paths relative to the session's root, as the events name them. */
  paths: Set<string>;
}

interface Track {
  root: string;
  workspaceId: string;
  worktreeKey: string;
  emit: (drafts: AppEventDraft[]) => void;
  current?: Turn;
  turns: Turn[];
  /** The attribution each path was last announced with. */
  announced: Map<string, boolean>;
}

export interface TrackedSession {
  /** The session's root: the folder its events' paths are relative to. */
  root: string;
  workspaceId: string;
  worktreeKey: string;
  /** Adds app events to the session (its normalizer numbers them). */
  emit: (drafts: AppEventDraft[]) => void;
}

export type DiffLookup =
  | { ok: true; root: string; workspaceId: string; baseline: TurnBaseline; attributable: boolean }
  | { ok: false; error: 'no-diff' };

export interface DiffTracker {
  open(key: string, session: TrackedSession): void;
  turnStarted(key: string, baseline: TurnBaseline | null): void;
  /** The session's events as they arrive: the writes of the running turn are recorded. */
  events(key: string, events: readonly AgentEvent[]): void;
  turnEnded(key: string): void;
  lookup(key: string, path: string): DiffLookup | undefined;
  close(key: string): void;
}

export function createDiffTracker(platform: NodeJS.Platform = process.platform): DiffTracker {
  const sessions = new Map<string, Track>();
  /** worktree key → absolute file path → writes, oldest first. */
  const writes = new Map<string, Map<string, { key: string; at: number }[]>>();
  let clock = 0;

  const absolute = (track: Track, path: string) => {
    const full = join(track.root, path);
    return platform === 'win32' ? full.toLowerCase() : full;
  };

  const log = (key: string, track: Track, path: string) => {
    let files = writes.get(track.worktreeKey);
    if (!files) writes.set(track.worktreeKey, (files = new Map()));
    const file = absolute(track, path);
    const list = files.get(file) ?? [];
    files.delete(file);
    list.push({ key, at: ++clock });
    files.set(file, list.slice(-WRITES_PER_FILE));
    if (files.size > FILES_PER_WORKTREE) files.delete(files.keys().next().value!);
  };

  /** Whether only the session `key` wrote `path` in its worktree since `turn` started. */
  const attributable = (key: string, track: Track, turn: Turn, path: string) =>
    !(writes.get(track.worktreeKey)?.get(absolute(track, path)) ?? []).some(
      (write) => write.key !== key && write.at >= turn.at,
    );

  /** The newest finished turn of the session that wrote `path`. */
  const lastTurn = (track: Track, path: string) => {
    for (let i = track.turns.length - 1; i >= 0; i--)
      if (track.turns[i]!.paths.has(path)) return track.turns[i]!;
    return undefined;
  };

  const announce = (key: string, track: Track, paths: Iterable<string>, onlyChanges: boolean) => {
    const drafts: AppEventDraft[] = [];
    for (const path of paths) {
      const turn = lastTurn(track, path);
      if (!turn?.baseline) continue;
      const value = attributable(key, track, turn, path);
      if (onlyChanges && track.announced.get(path) === value) continue;
      track.announced.set(path, value);
      drafts.push({
        type: 'file.diffAvailable',
        file: { path, external: false },
        attributable: value,
      });
    }
    if (drafts.length) track.emit(drafts);
  };

  return {
    open(key, session) {
      sessions.set(key, { ...session, turns: [], announced: new Map() });
    },
    turnStarted(key, baseline) {
      const track = sessions.get(key);
      if (track) track.current = { baseline, at: ++clock, paths: new Set() };
    },
    events(key, events) {
      const track = sessions.get(key);
      const turn = track?.current;
      if (!track || !turn) return;
      for (const event of events)
        if (event.type === 'file.written' && !event.file.external) {
          turn.paths.add(event.file.path);
          log(key, track, event.file.path);
        }
    },
    turnEnded(key) {
      const track = sessions.get(key);
      const turn = track?.current;
      if (!track || !turn) return;
      track.current = undefined;
      track.turns.push(turn);
      if (track.turns.length > TURNS_PER_SESSION) track.turns.shift();
      announce(key, track, turn.paths, false);
      // the same files, written earlier by other sessions of this worktree, are theirs no more
      const mine = new Set([...turn.paths].map((path) => absolute(track, path)));
      for (const [other, peer] of sessions) {
        if (other === key || peer.worktreeKey !== track.worktreeKey) continue;
        const shared = [...peer.announced.keys()].filter((path) => mine.has(absolute(peer, path)));
        if (shared.length) announce(other, peer, shared, true);
      }
    },
    lookup(key, path) {
      const track = sessions.get(key);
      if (!track) return undefined;
      const turn = lastTurn(track, path);
      if (!turn?.baseline) return { ok: false, error: 'no-diff' };
      return {
        ok: true,
        root: track.root,
        workspaceId: track.workspaceId,
        baseline: turn.baseline,
        attributable: attributable(key, track, turn, path),
      };
    },
    close(key) {
      sessions.delete(key);
    },
  };
}
