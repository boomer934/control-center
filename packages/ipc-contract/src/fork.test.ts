import { describe, expect, it } from 'vitest';
import { ClaudeHistoryRecordSchema, ClaudeUpdateSchema } from './claude';
import { ForkCreateResultSchema, ForkCreateSchema, ForkTurnSchema } from './fork';

const WS = 'a'.repeat(64);
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TURN = '16fd2706-8baf-433b-82eb-8c7fada847da';

describe('fork contract (phase 5i.3)', () => {
  it('names only a saved session, a turn and a provider', () => {
    const turn = { workspaceId: WS, provider: 'claude', historyId: ID, turnId: TURN };
    expect(ForkTurnSchema.parse(turn)).toEqual(turn);
    expect(ForkCreateSchema.parse({ ...turn, target: 'codex' })).toMatchObject({ target: 'codex' });
    // the renderer never chooses the folder, the branch or the Git point
    expect(ForkCreateSchema.safeParse({ ...turn, target: 'claude', folder: 'C:\\x' }).success).toBe(
      false,
    );
    expect(ForkTurnSchema.safeParse({ ...turn, provider: 'ollama' }).success).toBe(false);
    expect(ForkTurnSchema.safeParse({ ...turn, turnId: 'not-a-uuid' }).success).toBe(false);
  });

  it('answers with the branch workspace or a closed error', () => {
    expect(
      ForkCreateResultSchema.parse({
        ok: true,
        workspaceId: WS,
        historyId: ID,
        provider: 'claude',
        context: 'native',
        worktree: { name: 'app-vernier-abcd1234', branch: 'vernier/abcd1234' },
      }),
    ).toMatchObject({ ok: true });
    expect(ForkCreateResultSchema.safeParse({ ok: false, error: 'cancelled' }).success).toBe(true);
    expect(ForkCreateResultSchema.safeParse({ ok: false, error: 'other' }).success).toBe(false);
  });

  it('carries turn ends and origins in histories, and turn ends live', () => {
    const end = { kind: 'turn-end', turnId: TURN, checkpoint: null };
    expect(ClaudeHistoryRecordSchema.parse(end)).toEqual(end);
    expect(ClaudeUpdateSchema.safeParse({ ...end, id: ID }).success).toBe(true);
    const origin = {
      kind: 'origin',
      provider: 'codex',
      workspaceId: WS,
      historyId: ID,
      turnId: TURN,
      title: 'Source',
      worktree: { name: 'app', branch: null },
      context: 'export',
    };
    expect(ClaudeHistoryRecordSchema.parse(origin)).toEqual(origin);
    expect(ClaudeHistoryRecordSchema.safeParse({ ...origin, title: 'x'.repeat(121) }).success).toBe(
      false,
    );
  });
});
