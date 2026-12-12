/**
 * The composer's send to the secretary (boot `askSecretary` :1654-1703), shared by the pages whose box asks the
 * secretary directly: Main (W1/W2) and Goals (GW3 问秘书). One `requests/submit` (a request that continues an ideas
 * round is Goal-less: the Host takes its Goal from that round), then the one `requests/read` that brings the newest
 * answer. Only a `queued` reply is taken; a failed read only means there is no answer to show yet. Failure words come
 * from `api/error-text.ts` as boot.ts wrote them.
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import type { QueryJobRef } from '@dsh-workbench/workbench-contracts/query-job';
import { acceptedReply, readyValue, type HostClient } from '../../api/client.js';
import { writeTextOf } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { requestRootKey } from '../../view-model/main.js';
import { asRecord, asText } from '../../view-model/values.js';

/** One file quote as `requests/submit` takes it (boot:1661-1663, Main:4910-4912). */
export type RequestReference = { path: string; startLine: number | null; endLine: number | null; snapshot: string | null };
type SubmitRequest = { scope: CoreScope; goalId: string | null; text: string; continues: unknown; references: RequestReference[] };
/** The request's root (the page drops its waiting bubble by it), your words, and the answer if it is already there. */
export type Submitted = { root: string; input: string; answer: string | null };

async function submitRequest(client: HostClient, { scope, goalId, text, continues, references }: SubmitRequest): Promise<Submitted> {
  let requestRoot: unknown;
  try {
    requestRoot = acceptedReply(await client.post('requests/submit', scope, {
      commandId: globalThis.crypto.randomUUID(), goalId: continues === null ? goalId : null, text, continues, recipient: null, references,
    }), 'requests/submit', ['queued']).requestRoot;
  } catch (error) {
    throw new Error(writeTextOf(error));
  }
  let answer: string | null = null;
  try {
    const rounds = asRecord(readyValue<unknown>(await client.post('requests/read', scope, { requestRoot }), 'requests/read')).rounds;
    for (const round of Array.isArray(rounds) ? [...rounds].reverse() : []) {
      answer = asText(asRecord(round).answer) || null;
      if (answer !== null) break;
    }
  } catch {
    answer = null;
  }
  return { root: requestRootKey(requestRoot as QueryJobRef), input: text, answer };
}

export const useSubmitRequest = () => useCheckedWrite(submitRequest);
