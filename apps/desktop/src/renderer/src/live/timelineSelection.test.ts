import { expect, it } from 'vitest';
import { reconcileTimelineSelection, type TimelineSelection } from './timelineSelection';

it('discards pending timeline focus when switching lands on a different session', () => {
  const pending: TimelineSelection = {
    session: { workspaceId: 'target', provider: 'codex', id: 'old-session' },
  };
  expect(reconcileTimelineSelection(pending, 'target', 'codex', 'old-session')).toBe(pending);

  const remaining = reconcileTimelineSelection(pending, 'target', 'codex', 'new-session');
  expect(remaining).toBeUndefined();
  expect(reconcileTimelineSelection(remaining, 'target', 'codex', 'old-session')).toBeUndefined();
});
