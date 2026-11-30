import { expect, it } from 'vitest';
import data from '../compat.json' with { type: 'json' };
import snapshot from '../codex-protocol.json' with { type: 'json' };
import { agentCompat, codexProtocolSnapshotSchema, compatSchema } from './index';

it('validates the bundled compatibility data used at app startup', () => {
  expect(compatSchema.parse(data)).toEqual(agentCompat);
});

it('validates the committed Codex protocol snapshot', () => {
  expect(codexProtocolSnapshotSchema.parse(snapshot)).toEqual(snapshot);
});
