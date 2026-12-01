// Live merge of one Claude Code session: stream-json lines and hook records arrive one at a time,
// from two processes, and leave as one ordered AgentEvent list.
//
// It follows the rules of mergeClaudeSession, adapted to events that cannot be taken back once
// shown: the first source to report something wins and the other copy is dropped (both carry the
// same content; hooks are usually first and more precise in time). Subagent hooks whose spawning
// call is ambiguous wait for the stream's `parent_tool_use_id` (see ClaudeHooksNormalizer).
//
// A session is a series of runs (one `claude -p` process per turn, resumed with `--resume`): each
// run opens with `session.started` and closes with `session.ended`, and `seq` keeps counting
// across runs.
import {
  SCHEMA_VERSION,
  type AgentAccess,
  type AgentEvent,
  type AppEventDraft,
  type EventOf,
} from '../schema';
import type { ErrorDraft } from '../stack';
import { ClaudeHooksNormalizer } from './claude-hooks';
import { ClaudeStreamNormalizer } from './claude-stream';
import { EPOCH } from './common';

export interface LiveSessionContext {
  sessionId: string;
  /** Workspace root the agent runs in. */
  cwd: string;
}

interface Run {
  stream: ClaudeStreamNormalizer;
  hooks: ClaudeHooksNormalizer;
  seen: Set<string>;
  open: Map<string, EventOf<'tool.called'>>;
  hookStart?: EventOf<'session.started'>;
  hookEnd?: EventOf<'session.ended'>;
  /** Hook events that arrived before the stream's `init` (Claude Code runs SessionStart and
   * UserPromptSubmit before it prints `init`): they wait, so `session.started` keeps the model
   * and CLI version only the stream knows. */
  early: AgentEvent[];
  started: boolean;
  ended: boolean;
  /** Model and effort the app started the run with: the stream does not report the effort. */
  config: RunConfig;
}

/**
 * Model and effort the app passes to a run (phase 5f); absent: the CLI's own configuration.
 * `access` (phase 5j.1): the access level of the run; absent counts as `manual`.
 */
export interface RunConfig {
  model?: string;
  effort?: string;
  access?: AgentAccess;
}

/** Whether two run configurations differ; a missing access is `manual`. */
export function runConfigChanged(before: RunConfig | undefined, next: RunConfig): boolean {
  if (before === undefined)
    return (
      next.model !== undefined ||
      next.effort !== undefined ||
      (next.access ?? 'manual') !== 'manual'
    );
  return (
    before.model !== next.model ||
    before.effort !== next.effort ||
    (before.access ?? 'manual') !== (next.access ?? 'manual')
  );
}

/** Key under which two copies of the same fact are recognized; undefined: always kept. */
function keyOf(e: AgentEvent): string | undefined {
  switch (e.type) {
    case 'tool.called':
      return `called:${e.toolUseId}`;
    case 'tool.completed':
    case 'tool.failed':
      return `terminal:${e.toolUseId}`;
    case 'file.read':
    case 'file.written':
      return `${e.type}:${e.toolUseId}`;
    case 'agent.spawned':
      return `spawned:${e.agentId}`;
    case 'agent.finished':
      return `finished:${e.agentId}`;
    case 'mcp.called':
      return `mcp:${e.toolUseId}`;
    case 'message.user':
      return `user:${e.agentId}\u0000${e.text}`;
    default:
      return undefined;
  }
}

export class LiveClaudeSession {
  private seq = 0;
  private last = EPOCH;
  private run: Run | undefined;
  private config: RunConfig | undefined;
  private readonly ctx: LiveSessionContext;

  constructor(ctx: LiveSessionContext) {
    this.ctx = ctx;
  }

  /** Events emitted so far, in all runs. */
  get count(): number {
    return this.seq;
  }

  /**
   * Starts a new run (a new `claude` process), ending the previous one if it is still open.
   * `config`: what the app passes to the run (absent: same as the previous run). When it differs
   * from the configuration of the last run that really started, a `session.configChanged` (by the
   * user) comes right before this run's `session.started`, and only then: a run that dies before
   * starting changes nothing, so a retry with the same choice reports it again.
   */
  startRun(at?: string, config?: RunConfig): AgentEvent[] {
    const out = this.run ? this.endRun(at) : [];
    const next = config
      ? { model: config.model, effort: config.effort, access: config.access }
      : { ...this.config };
    const norm = { sessionId: this.ctx.sessionId, cwd: this.ctx.cwd };
    const startAt = at ?? (this.last === EPOCH ? undefined : this.last);
    this.run = {
      stream: new ClaudeStreamNormalizer(norm, { startAt }),
      hooks: new ClaudeHooksNormalizer(norm, { startAt, holdAmbiguous: true }),
      seen: new Set(),
      open: new Map(),
      early: [],
      started: false,
      ended: false,
      config: next,
    };
    return out;
  }

  /**
   * The configuration of the session's earlier runs, when it resumes from the history: the first
   * run then reports a change only if it differs.
   */
  restoreConfig(config: RunConfig): void {
    this.config = {
      model: config.model,
      effort: config.effort,
      access: config.access ?? this.config?.access,
    };
  }

  /** One stream-json line of the current run. `at`: when it arrived (few lines carry a time). */
  stream(line: unknown, at: string): AgentEvent[] {
    const run = this.current(at);
    const out: AgentEvent[] = [];
    for (const e of run.stream.push(line, at)) {
      this.take(run, e, 'stream', out);
      if (e.type === 'tool.called' && e.agentId !== 'main')
        for (const h of run.hooks.learn(e.toolUseId, e.agentId)) this.take(run, h, 'hooks', out);
    }
    return out;
  }

  /** One hook record `{ capturedAt, payload }` of the current run. */
  hook(record: unknown): AgentEvent[] {
    const run = this.current();
    const out: AgentEvent[] = [];
    for (const e of run.hooks.push(record)) this.take(run, e, 'hooks', out);
    return out;
  }

  /**
   * The run's process is gone: release held hooks, close the calls nobody closed (a call refused
   * at a prompt never gets a result) and end the run if the stream did not.
   */
  endRun(at?: string, reason = 'process-exited'): AgentEvent[] {
    const run = this.run;
    if (!run) return [];
    const out: AgentEvent[] = [];
    for (const e of run.hooks.flush()) this.take(run, e, 'hooks', out);
    if (!run.ended && (run.started || run.hookStart || run.early.length > 0)) {
      this.ensureStarted(run, at ?? this.last, out);
      const timestamp = at ?? this.last;
      this.closeOpen(run, timestamp, out);
      run.ended = true;
      this.emit(
        run.hookEnd ?? {
          ...this.envelope(timestamp),
          type: 'session.ended',
          ok: false,
          status: 'failed',
          reason,
        },
        out,
      );
    }
    this.run = undefined;
    return out;
  }

  /**
   * Errors the app found in the project's own output (the integrated terminal, phase 5e), added
   * to this session so the timeline shows them next to what the agent did before.
   */
  appErrors(drafts: readonly ErrorDraft[], at: string): AgentEvent[] {
    return this.appEvents(
      drafts.map((draft) => ({ ...draft, type: 'error.detected' as const })),
      at,
    );
  }

  /**
   * Events the app adds to this session itself (source `app`): errors of the project's output,
   * the test runs and the diffs of phase 5i.1.
   */
  appEvents(drafts: readonly AppEventDraft[], at: string): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const draft of drafts) this.emit({ ...this.envelope(at), ...draft } as AgentEvent, out);
    return out;
  }

  private current(at?: string): Run {
    if (!this.run) this.startRun(at);
    return this.run as Run;
  }

  /** Envelope of an event the app adds itself (source `app`). */
  private envelope(timestamp: string) {
    return {
      schemaVersion: SCHEMA_VERSION,
      id: `${this.ctx.sessionId}:app`,
      sessionId: this.ctx.sessionId,
      seq: 0,
      timestamp,
      source: 'app' as const,
      provider: 'claude' as const,
      agentId: 'main' as const,
    };
  }

  private ensureStarted(run: Run, timestamp: string, out: AgentEvent[]): void {
    if (run.started) return;
    run.started = true;
    const started = run.hookStart ?? { ...this.envelope(timestamp), type: 'session.started' };
    this.applyConfig(run, started.timestamp, out);
    this.emit(started, out);
    this.releaseEarly(run, out);
  }

  private releaseEarly(run: Run, out: AgentEvent[]): void {
    const early = run.early;
    run.early = [];
    for (const e of early) this.take(run, e, 'hooks', out);
  }

  private take(run: Run, e: AgentEvent, from: 'stream' | 'hooks', out: AgentEvent[]): void {
    if (run.ended) return;
    if (e.type === 'session.started') {
      if (from === 'hooks') {
        run.hookStart ??= e;
        return;
      }
      if (run.started) return;
      run.started = true;
      const earlier = run.hookStart && run.hookStart.timestamp < e.timestamp;
      const started = earlier && run.hookStart ? { ...e, timestamp: run.hookStart.timestamp } : e;
      this.applyConfig(run, started.timestamp, out);
      this.emit(started, out);
      this.releaseEarly(run, out);
      return;
    }
    if (e.type === 'session.ended') {
      if (from === 'hooks') {
        run.hookEnd ??= e;
        return;
      }
      this.ensureStarted(run, e.timestamp, out);
      this.closeOpen(run, e.timestamp, out);
      run.ended = true;
      const reason = e.reason ?? run.hookEnd?.reason;
      this.emit(reason === undefined ? e : { ...e, reason }, out);
      return;
    }
    if (!run.started && from === 'hooks') {
      run.early.push(e);
      return;
    }
    this.ensureStarted(run, e.timestamp, out);
    const key = keyOf(e);
    if (key !== undefined) {
      if (run.seen.has(key)) return;
      run.seen.add(key);
    }
    if (e.type === 'tool.called' && e.kind !== 'agent') run.open.set(e.toolUseId, e);
    if (e.type === 'tool.completed' || e.type === 'tool.failed') run.open.delete(e.toolUseId);
    this.emit(e, out);
  }

  private closeOpen(run: Run, timestamp: string, out: AgentEvent[]): void {
    for (const called of run.open.values()) {
      const { kind: _kind, tool: _tool, target: _target, type: _type, ...common } = called;
      run.seen.add(`terminal:${called.toolUseId}`);
      this.emit(
        {
          ...common,
          type: 'tool.failed',
          timestamp,
          reason: 'interrupted',
          detail: 'no result before the session ended',
        },
        out,
      );
    }
    run.open.clear();
  }

  /** The run starts: record a change of model or effort against the last run that started. */
  private applyConfig(run: Run, timestamp: string, out: AgentEvent[]): void {
    const next = run.config;
    const before = this.config;
    const changed = runConfigChanged(before, next);
    this.config = next;
    if (!changed) return;
    this.emit(
      {
        ...this.envelope(timestamp),
        type: 'session.configChanged',
        ...(next.model === undefined ? {} : { model: next.model }),
        ...(next.effort === undefined ? {} : { effort: next.effort }),
        ...(next.access === undefined ? {} : { access: next.access }),
        ...(before?.model === undefined ? {} : { previousModel: before.model }),
        ...(before?.effort === undefined ? {} : { previousEffort: before.effort }),
        ...(before?.access === undefined ? {} : { previousAccess: before.access }),
        by: 'user',
      },
      out,
    );
  }

  private emit(e: AgentEvent, out: AgentEvent[]): void {
    const effort = this.run?.config.effort;
    if (e.type === 'session.started' && e.effort === undefined && effort !== undefined)
      e = { ...e, effort };
    const seq = this.seq++;
    const timestamp = e.timestamp < this.last ? this.last : e.timestamp;
    this.last = timestamp;
    out.push({ ...e, seq, id: `${this.ctx.sessionId}:${seq}`, timestamp });
  }
}
