// What a Claude session can run with (phase 5f, ADR 0017): the models and efforts offered in the
// chat, and the defaults of the user's Claude Code configuration.
//
// Claude Code takes `--model <alias|name>` and `--effort <level>` on every `claude -p` run, and
// each turn of the app is its own run: a choice made in the chat applies from the next turn
// without restarting anything. The user's settings are only read, never written (rule 8).
import { open, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentCompat } from '@control-center/agent-compat';
import {
  agentAccessSchema,
  effortSchema,
  modelIdSchema,
  redactSecrets,
} from '@control-center/event-schema';
import {
  isConfigInCatalog,
  MAX_AGENT_MODELS,
  type AgentAccess,
  type AgentCatalog,
  type AgentConfig,
  type AgentModel,
} from '@control-center/ipc-contract';

/** Fallback `--effort` levels from packages/agent-compat/compat.json. */
export const CLAUDE_EFFORTS: readonly string[] = agentCompat.claude.fallbackEfforts;

/**
 * The aliases Claude Code resolves to the latest model of each family: only the fallback, when the
 * CLI did not list its models (`initialize`, see ./catalog.ts).
 */
export const CLAUDE_MODELS: readonly AgentModel[] = agentCompat.claude.fallbackModels.map(
  (model) => ({
    ...model,
    efforts: [...CLAUDE_EFFORTS],
  }),
);

export const MAX_SETTINGS_BYTES = 256 * 1024;
const NONE: AgentConfig = { model: null, effort: null };

/**
 * A model id that may leave the main process: valid for the schema and left untouched by the
 * secret redaction. A value that looks like a credential would reach the renderer in the catalog
 * and, once cleaned, turn the event that names it into one outside the schema.
 */
export function safeModelId(value: unknown): string | null {
  const id = modelIdSchema.safeParse(value).data;
  return id !== undefined && redactSecrets(id) === id ? id : null;
}

/**
 * Reads at most `max` bytes from an open file; undefined when it is not a regular file or holds
 * more. The size is checked on the descriptor and again on what is read: a file that grows or is
 * replaced after the check cannot push past the limit.
 */
export async function readLimited(handle: FileHandle, max: number): Promise<string | undefined> {
  const info = await handle.stat();
  if (!info.isFile() || info.size > max) return undefined;
  const buffer = Buffer.alloc(max + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return length > max ? undefined : buffer.subarray(0, length).toString('utf8');
}

/**
 * `model` and `effortLevel` of `~/.claude/settings.json`, when present and valid. Anything else
 * (missing file, too large, not JSON, a value outside the schemas, a credential-like model) reads
 * as "not set". The file is opened once, read-only, and never written (rule 8).
 */
export async function readClaudeDefaults(home: string = homedir()): Promise<AgentConfig> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(join(home, '.claude', 'settings.json'), 'r');
    const text = await readLimited(handle, MAX_SETTINGS_BYTES);
    if (text === undefined) return NONE;
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return NONE;
    const settings = value as Record<string, unknown>;
    return {
      model: safeModelId(settings.model),
      effort: effortSchema.safeParse(settings.effortLevel).data ?? null,
    };
  } catch {
    return NONE;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The catalog of a session: the models the CLI listed (else the aliases), plus the configured
 * model when it is a full name the list does not cover. `chosen` (the last choice of a resumed
 * session) becomes the current choice only if this catalog offers it: a saved value never adds a
 * model or an effort by itself.
 */
export function claudeCatalog(
  defaults: AgentConfig,
  chosen?: AgentConfig,
  discovered?: readonly AgentModel[],
): AgentCatalog {
  const models = [...(discovered?.length ? discovered : CLAUDE_MODELS)].slice(0, MAX_AGENT_MODELS);
  const configured = safeModelId(defaults.model);
  if (configured !== null && !models.some((m) => m.id === configured)) {
    // the configured model must stay choosable: on a full list it takes the last place
    if (models.length >= MAX_AGENT_MODELS) models.pop();
    models.push({ id: configured, label: configured, efforts: [...CLAUDE_EFFORTS] });
  }
  const current =
    chosen &&
    (chosen.model === null || safeModelId(chosen.model) !== null) &&
    isConfigInCatalog(chosen, models)
      ? chosen
      : NONE;
  return { models, defaults: { ...defaults, model: configured }, current };
}

/**
 * Claude Code's permission mode for each access level (phase 5j.1, ADR 0023). The mode is always
 * passed, `manual` included: a `defaultMode` in the user's settings never decides the level.
 * `manual` is the name `--help` lists; the `init` line reports it as `default`.
 */
export const CLAUDE_PERMISSION_MODES = {
  manual: 'manual',
  'auto-edit': 'acceptEdits',
  full: 'bypassPermissions',
} as const satisfies Record<AgentAccess, string>;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[AgentAccess];

/**
 * How much a permission mode lets Claude do without asking: `plan` least, then `default`,
 * `acceptEdits` and `bypassPermissions`. A mode the app does not know ranks with the widest.
 */
export function permissionModeRank(mode: string): number {
  switch (mode) {
    case 'plan':
      return 0;
    case 'manual':
    case 'default':
      return 1;
    case 'acceptEdits':
      return 2;
    default:
      return 3;
  }
}

/** The modes Claude Code 2.1.326 reports; any other is treated as wider than every level. */
export function isKnownPermissionMode(mode: string): boolean {
  return ['plan', 'default', 'manual', 'acceptEdits', 'bypassPermissions'].includes(mode);
}

/** Whether the mode an `init` line reports is the one asked for (`default` is `manual`). */
export function samePermissionMode(reported: string, asked: string): boolean {
  const name = (mode: string) => (mode === 'default' ? 'manual' : mode);
  return name(reported) === name(asked);
}

/**
 * Command line switches for a run; nothing for the values left to the CLI. The values are
 * checked again here, the last step before the command line: never an argument that starts
 * with `-` or carries a space.
 */
export function claudeConfigArgs(config: AgentConfig): string[] {
  return [
    ...(config.model === null ? [] : ['--model', modelIdSchema.parse(config.model)]),
    ...(config.effort === null ? [] : ['--effort', effortSchema.parse(config.effort)]),
    '--permission-mode',
    CLAUDE_PERMISSION_MODES[agentAccessSchema.parse(config.access ?? 'manual')],
  ];
}
