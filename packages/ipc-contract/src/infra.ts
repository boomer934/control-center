import { z } from 'zod';
import { detectedErrorSchema } from '@control-center/event-schema';
import { SourcePathSchema, WorkspaceIdSchema } from './workspace';

const count = z.int().nonnegative();

export const MachineSnapshotSchema = z.strictObject({
  docker: z.strictObject({ running: count }).nullable(),
  ports: z.strictObject({ listening: count, wildcard: count }).nullable(),
  gpu: z.strictObject({ usedMiB: count, totalMiB: count }).nullable(),
  ollama: z
    .strictObject({
      models: z
        .array(
          z.strictObject({
            name: z.string().min(1).max(180),
            inVram: z.boolean(),
          }),
        )
        .max(128),
    })
    .nullable(),
});

export type MachineSnapshot = z.infer<typeof MachineSnapshotSchema>;

// ── Docker (phase 6.0, ADR 0024) ──────────────────────────────────────────────
// The renderer names a container only by its full 64-hex id, taken from `infra:docker-containers`;
// never by a name, a prefix or an endpoint. The main decides the pipe, the endpoint and the method.

/** A full container id as the Engine API lists it: exactly 64 lowercase hex digits. */
export const DockerContainerIdSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Engine API container states (`State` of `/containers/json`). */
export const DOCKER_CONTAINER_STATES = [
  'created',
  'running',
  'paused',
  'restarting',
  'removing',
  'exited',
  'dead',
] as const;

const port = z.int().min(0).max(65_535);
const label = z.string().max(256);

export const DockerPortSchema = z.strictObject({
  privatePort: port,
  publicPort: port.nullable(),
  /** The host address it is published on (`0.0.0.0`, `::`, `127.0.0.1`…), when published. */
  ip: z.string().max(64).nullable(),
  type: z.enum(['tcp', 'udp', 'sctp']),
});

export const DockerContainerSchema = z.strictObject({
  id: DockerContainerIdSchema,
  name: label,
  image: label,
  state: z.enum(DOCKER_CONTAINER_STATES),
  /** The Engine's human status ("Up 3 minutes"), cleaned. */
  status: z.string().max(128),
  ports: z.array(DockerPortSchema).max(64),
  /** `com.docker.compose.project`, when the container belongs to a Compose project. */
  composeProject: label.nullable(),
  /** Creation time, Unix seconds. */
  created: z.int().nonnegative(),
});
export type DockerContainer = z.infer<typeof DockerContainerSchema>;

/** `unavailable`: no Docker Engine answers on the local pipe (not installed or not running). */
/**
 * `unavailable`: no Engine answers (an empty state, not an error); `busy`: this window already has
 * the most list calls open at once; `ok`: the list, with a revision that changes when it does.
 * The revision never goes back for fresh data: a read that started before an action answers late
 * with the revision it started from, lower than the one `infra:changed` announced. Keep the list
 * with the highest revision seen and drop the others.
 */
export const DockerContainersResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('busy') }),
  z.strictObject({
    status: z.literal('ok'),
    revision: count,
    containers: z.array(DockerContainerSchema).max(512),
  }),
]);
export type DockerContainersResult = z.infer<typeof DockerContainersResultSchema>;

export const DockerStatsRequestSchema = z.strictObject({ id: DockerContainerIdSchema });
export const DockerStatsSchema = z.strictObject({
  cpuPercent: z.number().nonnegative().nullable(),
  memoryBytes: count.nullable(),
});
export const DockerStatsResultSchema = DockerStatsSchema.nullable();
export type DockerStats = z.infer<typeof DockerStatsSchema>;

export const DOCKER_ACTIONS = ['start', 'stop', 'restart'] as const;
export type DockerAction = (typeof DOCKER_ACTIONS)[number];

export const DockerActionRequestSchema = z.strictObject({
  id: DockerContainerIdSchema,
  action: z.enum(DOCKER_ACTIONS),
});
export type DockerActionRequest = z.infer<typeof DockerActionRequestSchema>;

/**
 * - `done`: the Engine did it (or it was already so);
 * - `disabled`: Settings › Infra › "Allow container actions" is off;
 * - `cancelled`: the native confirmation was refused;
 * - `busy`: another confirmation or action is still open;
 * - `pending`: sent, but the Engine has not answered in time or the answer was lost; it may still
 *   be doing it, so new actions answer `busy` until it answers or the container has settled, and
 *   `infra:changed` follows;
 * - `not-found`, `unavailable`, `failed`: the container, the Engine, the request.
 */
export const DockerActionResultSchema = z.enum([
  'done',
  'disabled',
  'cancelled',
  'busy',
  'pending',
  'not-found',
  'unavailable',
  'failed',
]);
export type DockerActionResult = z.infer<typeof DockerActionResultSchema>;

export const DockerLogsSubscribeSchema = z.strictObject({ id: DockerContainerIdSchema });
export const DockerLogsSubscriptionSchema = z.strictObject({ subscription: z.uuid() });

export const DockerLogsSubscribeResultSchema = z.union([
  z.enum(['not-found', 'unavailable', 'limit']),
  DockerLogsSubscriptionSchema,
]);
export type DockerLogsSubscribeResult = z.infer<typeof DockerLogsSubscribeResultSchema>;

export const DockerLogLineSchema = z.strictObject({
  stream: z.enum(['stdout', 'stderr']),
  /** One line, without escape sequences or control characters, at most 4096 characters. */
  text: z.string().max(4096),
});
export type DockerLogLine = z.infer<typeof DockerLogLineSchema>;

/**
 * Pushed to the subscribing window only. `dropped` counts lines skipped because the container
 * wrote faster than the limit; `ended` closes the subscription (container stopped, Engine gone,
 * error). After `ended` the subscription id is dead.
 */
export const DockerLogsUpdateSchema = z.strictObject({
  subscription: z.uuid(),
  lines: z.array(DockerLogLineSchema).max(500),
  dropped: count,
  ended: z.enum(['stopped', 'unavailable', 'failed']).nullable(),
});
export type DockerLogsUpdate = z.infer<typeof DockerLogsUpdateSchema>;

/** The container list changed: the renderer reloads `infra:docker-containers`. */
export const InfraChangedSchema = z.strictObject({ revision: count });

/** Settings › Infra. Container actions are off by default. */
export const InfraSettingsSchema = z.strictObject({ allowContainerActions: z.boolean() });
export type InfraSettings = z.infer<typeof InfraSettingsSchema>;

export const ProjectErrorContextSchema = detectedErrorSchema
  .pick({
    message: true,
    language: true,
    origin: true,
    line: true,
    column: true,
  })
  .extend({ path: z.string().max(1024).pipe(SourcePathSchema).optional() });
export type ProjectErrorContext = z.infer<typeof ProjectErrorContextSchema>;

export const CancelProjectErrorExplanationSchema = z.strictObject({ requestId: z.uuid() });
export const ExplainProjectErrorSchema = CancelProjectErrorExplanationSchema.extend({
  workspaceId: WorkspaceIdSchema,
  error: ProjectErrorContextSchema,
});
export const OllamaModelNameSchema = z.string().regex(/^[A-Za-z0-9_.:/-]{1,180}$/);
export const ExplainProjectErrorResultSchema = z.union([
  z.enum(['unavailable', 'no-model', 'busy', 'failed', 'cancelled', 'timed-out']),
  z.strictObject({ model: OllamaModelNameSchema, text: z.string().min(1).max(16_000) }),
]);
export type ExplainProjectErrorResult = z.infer<typeof ExplainProjectErrorResultSchema>;
