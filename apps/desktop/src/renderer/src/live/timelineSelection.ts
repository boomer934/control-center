import type { ChatProvider, SessionIdentity } from '../chat/identity';
import type { TimelineMark } from './replay';

export interface TimelineSelection {
  session: SessionIdentity;
  mark?: TimelineMark;
}

/** Reconcile the pending focus with the session actually shown after switching. */
export function reconcileTimelineSelection(
  selection: TimelineSelection | undefined,
  workspaceId: string | undefined,
  provider: ChatProvider,
  sessionId: string | undefined,
): TimelineSelection | undefined {
  if (
    selection?.session.id === sessionId &&
    selection?.session.workspaceId === workspaceId &&
    selection?.session.provider === provider
  ) {
    return selection;
  }
}
