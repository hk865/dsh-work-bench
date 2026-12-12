/**
 * Main's own writes of the conversation (spec §4): W3 采用方案 X (`requests/select-idea`) and W22 a Query round's 停止
 * (`queries/cancel`); W1/W2 the composer's send is the shared `useSubmitRequest` (`components/Composer/submit.ts`). The card slot's writes are the decision
 * card's hooks; the Goal bar's are the Goal bar's; the folded check notice's 撤回 (W24) is `useWithdrawCheck`. Failure
 * words come from `api/error-text.ts` as boot.ts wrote them; a success reads the project again.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef, QueryRunRef } from '@dsh-workbench/workbench-contracts/query-job';
import { acceptedReply, type HostClient } from '../../api/client.js';
import { writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';

type SelectIdea = { scope: CoreScope; round: QueryJobRef; index: number };

/** W3 (boot:1523-1538): only a `queued` answer is taken; anything else is the common write sentence. */
async function selectIdea(client: HostClient, { scope, round, index }: SelectIdea): Promise<void> {
  try {
    acceptedReply(await client.post('requests/select-idea', scope, { commandId: globalThis.crypto.randomUUID(), round, index }),
      'requests/select-idea', ['queued']);
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
}

export const useSelectIdea = () => useCheckedWrite(selectIdea);

type StopQuery = { scope: CoreScope; queryRunRef: QueryRunRef };

/** W22 (boot:2201-2214): the Query run's own scope, as its steps read uses. */
async function stopQueryRun(client: HostClient, { scope, queryRunRef }: StopQuery): Promise<void> {
  try {
    acceptedReply(await client.post('queries/cancel', scope, { queryRunRef }), 'queries/cancel', ['ready']);
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
}

export const useStopQueryRun = () => useCheckedWrite(stopQueryRun);
