/**
 * The full architecture page's writes (ArchOverview spec §4, AW1–AW4; boot.ts `stopExploration`,
 * `continueExploration`, `deepenBlock`, `commitKnowledge`, `checkSemanticLinks`). Each is a `useCheckedWrite` whose
 * `send` throws an Error carrying the page's sentence (`knowledgeWriteTextOf`, `SEMANTIC_CHECK_FAIL_WORD`, unchanged
 * words); a success reads the project again. Every write goes to the workspace of the row it was clicked on (boot
 * `archRowScope`). The in-flight and failure state is the page's own, per row, module or check, as on the board.
 */
import { useMemo } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { RouteError, committedValue, readyValue, type HostClient } from '../../api/client.js';
import { knowledgeWriteTextOf, logReadError } from '../../api/error-text.js';
import { useCheckedWrite } from '../../api/hooks.js';
import { SEMANTIC_CHECK_FAIL_WORD, type ArchDeepenRow, type ArchExploreRow } from '../../view-model/arch-overview.js';

type Scoped<T> = T & { scope: CoreScope };
const scopeOf = (row: { projectId: string; workspaceId: string }): CoreScope => ({ projectId: row.projectId, workspaceId: row.workspaceId });
const meta = () => ({ requestId: crypto.randomUUID(), expected: [] });

/** AW1: stop the running initialization, or continue the one that waits; the owner checks the person, no pins. */
async function explore(client: HostClient, { scope, action }: Scoped<{ action: 'stop' | 'continue' }>): Promise<void> {
  const route = action === 'stop' ? 'workspaces/exploration/stop' : 'workspaces/exploration/continue';
  try {
    committedValue(await client.write(route, scope, { input: { workspace: scope }, meta: meta() }), route);
  } catch (error) {
    throw new Error(knowledgeWriteTextOf(error));
  }
}

/** AW2: one more layer under one catalog module. */
async function deepen(client: HostClient, { scope, moduleId }: Scoped<{ moduleId: string }>): Promise<void> {
  try {
    committedValue(await client.write('workspaces/exploration/deepen', scope, {
      input: { workspace: scope, module: { projectId: scope.projectId, moduleId } }, meta: meta(),
    }), 'workspaces/exploration/deepen');
  } catch (error) {
    throw new Error(knowledgeWriteTextOf(error));
  }
}

/** AW3: commit the knowledge files; `null` lets the Host write its own message. `ready` is the one success. */
async function commit(client: HostClient, { scope, message }: Scoped<{ message: string | null }>): Promise<void> {
  try {
    readyValue(await client.post('knowledge/commit', scope, { message }), 'knowledge/commit');
  } catch (error) {
    throw new Error(knowledgeWriteTextOf(error));
  }
}

/** AW4: re-check links; a row whose `verification` is null is no longer a link. The error's `code` tells the page
 * to stop offering 重新核对 (`not_found`). */
async function check(client: HostClient, { scope, items }: Scoped<{ items: Array<{ noteId: string; version: number }> }>): Promise<{ removed: boolean }> {
  try {
    const reply = readyValue<{ items: Array<{ verification: unknown }> }>(
      await client.post('architecture/semantic-links/check', scope, { items }), 'architecture/semantic-links/check');
    return { removed: reply.items.some((item) => item.verification === null) };
  } catch (error) {
    logReadError(error);
    const code = error instanceof RouteError ? (error.code === 'not_found' ? 'not_found' : 'other') : 'network';
    throw Object.assign(new Error(SEMANTIC_CHECK_FAIL_WORD[code]), { code });
  }
}

const done = async <T>(result: Promise<{ ok: true; value: T } | { ok: false; error: Error }>): Promise<T> => {
  const r = await result;
  if (!r.ok) throw r.error;
  return r.value;
};

/** The page's four writes; each resolves when done or rejects with the sentence to show. */
export function useArchActions(scope: CoreScope | null) {
  const exp = useCheckedWrite(explore);
  const deep = useCheckedWrite(deepen);
  const com = useCheckedWrite(commit);
  const chk = useCheckedWrite(check);
  return useMemo(() => ({
    explore: (row: ArchExploreRow) => done(exp.run({ scope: scopeOf(row), action: row.action })),
    deepen: (row: ArchDeepenRow) => done(deep.run({ scope: scopeOf(row), moduleId: row.moduleId })),
    commit: (row: { projectId: string; workspaceId: string }, message: string | null) => done(com.run({ scope: scopeOf(row), message })),
    check: (items: Array<{ noteId: string; version: number }>) =>
      (scope === null ? Promise.resolve({ removed: false }) : done(chk.run({ scope, items }))),
  }), [exp.run, deep.run, com.run, chk.run, scope]);
}
