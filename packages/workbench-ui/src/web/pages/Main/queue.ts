/**
 * Main's own part of the decision reads: the open node review card's body (R13e), `readNodeReview`, made only while
 * that card is open. The queue itself is the shared `useDecisionQueue` (components/DecisionCard/queue.ts), the same
 * read the Decide page draws.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, type HostClient } from '../../api/client.js';
import { logReadError } from '../../api/error-text.js';
import type { DecideSource, NodeReviewDeliveryRead } from '../../view-model/decide.js';
import type { UncommittedFileV1 } from '@dsh-workbench/workbench-contracts/workspace-files';

/** R13e: one node review card's body, `null` when the delivery read failed (that card's “暂时读不到”). */
export type NodeReviewRead = NonNullable<DecideSource['nodeReviews']>[string];

/** A read whose failure is only that card's “暂时读不到”: logged, `null`. */
async function readOrNull<T>(client: HostClient, scope: CoreScope, route: 'goals/delivery' | 'files/uncommitted', input: unknown,
  signal: AbortSignal): Promise<T | null> {
  try {
    return readyValue<T>(await client.post(route, scope, input, signal), route);
  } catch (error) {
    logReadError(error);
    return null;
  }
}

/**
 * R13e (boot:3700-3755, nru-work §5 规则 15): the open node review card's body, read only while the card is open — the
 * Goal's `goals/delivery` and one `files/uncommitted` for its pending nodes' files. A failed delivery read is `null`,
 * that card's error, never “nothing waits”; a failed files read leaves the counts unreadable.
 */
export async function readNodeReview(client: HostClient, scope: CoreScope, goalId: string, signal: AbortSignal): Promise<NodeReviewRead> {
  const goalRef = { aggregateType: 'Goal' as const, projectId: scope.projectId, goalId };
  const delivery = await readOrNull<NodeReviewDeliveryRead>(client, scope, 'goals/delivery', { goalRef }, signal);
  if (delivery === null) return null;
  for (const row of delivery.nodes) {
    if (row.pending && row.draft?.status === 'failed') logReadError(row.draft.failureReason ?? 'the secretary draft failed');
  }
  const workspaceId = delivery.goal.workspaceRef.workspaceId || scope.workspaceId;
  const paths = [...new Set(delivery.nodes.filter((row) => row.pending).flatMap((row) => row.files.map((file) => file.path)))];
  const read = paths.length === 0 ? null : await readOrNull<{ files: UncommittedFileV1[] }>(client, scope, 'files/uncommitted', {
    workspace: { aggregateType: 'Workspace', projectId: scope.projectId, workspaceId }, paths }, signal);
  return { delivery, files: read?.files ?? [] };
}
