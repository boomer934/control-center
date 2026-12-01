// Test suites of an agent session's worktree and the diffs of its files (phase 5i.1, ADR 0025).
//
// A suite comes from the project's own files (`package.json` scripts `test` and `test:*`,
// `pytest` in `pyproject.toml`) and runs only after the user confirmed it in a native dialog of
// the main, bound to the exact command: a script changed since then must be confirmed again. A run
// belongs to a session: it goes in that session's worktree and its start and end are events of
// that session (`test.started`, `test.finished`).
import { z } from 'zod';
import { ClaudeSessionIdSchema } from './claude';
import { GitErrorSchema, GitPatchSchema, GitPathSchema } from './git';

/** `npm:test`, `npm:test:unit`, `pytest`. */
export const TestSuiteIdSchema = z
  .string()
  .regex(/^(?:npm:test(?::[A-Za-z0-9._-]{1,60})?|pytest)$/, 'unknown test suite id');
export type TestSuiteId = z.infer<typeof TestSuiteIdSchema>;

export const MAX_TEST_SUITES = 40;

export const TestSuiteSchema = z.strictObject({
  id: TestSuiteIdSchema,
  /** What the app runs, as a person would type it: `npm run test:unit`, `python -m pytest`. */
  label: z.string().min(1).max(200),
  /** What the script itself runs (npm), as `package.json` writes it, cleaned; empty for pytest. */
  command: z.string().max(1000),
  /** The user confirmed this exact command for the workspace. */
  confirmed: z.boolean(),
});
export type TestSuite = z.infer<typeof TestSuiteSchema>;

export const TestsTargetSchema = z.strictObject({ id: ClaudeSessionIdSchema });

export const TestsListSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    suites: z.array(TestSuiteSchema).max(MAX_TEST_SUITES),
    /** The run going on in the session's worktree, whoever started it. */
    running: z.strictObject({ runId: z.uuid(), suite: TestSuiteIdSchema }).nullable(),
  }),
  z.strictObject({ ok: z.literal(false), error: z.enum(['closed', 'workspace-unavailable']) }),
]);
export type TestsList = z.infer<typeof TestsListSchema>;

export const TestsConfirmSchema = TestsTargetSchema.extend({ suite: TestSuiteIdSchema });
export const TestsConfirmResultSchema = z.enum([
  'confirmed',
  'cancelled',
  'not-found',
  'closed',
  'workspace-unavailable',
  'runner-unavailable',
]);
export type TestsConfirmResult = z.infer<typeof TestsConfirmResultSchema>;

/**
 * A file the run is limited to, relative to the session's root. It reaches the runner's command
 * line (through `cmd.exe` for npm scripts), so only plain path characters pass.
 */
export const TestFileSchema = z
  .string()
  .min(1)
  .max(260)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/, 'unsupported path');

export const TestsRunSchema = TestsTargetSchema.extend({
  suite: TestSuiteIdSchema,
  file: TestFileSchema.optional(),
});
export const TestsRunResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), runId: z.uuid() }),
  z.strictObject({
    ok: z.literal(false),
    error: z.enum([
      'closed',
      'workspace-unavailable',
      'not-found',
      'unconfirmed',
      'busy',
      'invalid-file',
      'runner-unavailable',
    ]),
  }),
]);
export type TestsRunResult = z.infer<typeof TestsRunResultSchema>;

/** The diff of one file of a session, from the baseline of the turn that wrote it. */
export const SessionDiffRequestSchema = z.strictObject({
  id: ClaudeSessionIdSchema,
  path: GitPathSchema,
});
export const SessionDiffErrorSchema = z.union([GitErrorSchema, z.enum(['no-diff', 'closed'])]);
export type SessionDiffError = z.infer<typeof SessionDiffErrorSchema>;
export const SessionDiffSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    value: z.strictObject({
      patch: GitPatchSchema,
      /** False: another session wrote the same file in this worktree since that baseline. */
      attributable: z.boolean(),
    }),
  }),
  z.strictObject({ ok: z.literal(false), error: SessionDiffErrorSchema }),
]);
export type SessionDiff = z.infer<typeof SessionDiffSchema>;
