/**
 * The settings page's writes (page spec §4). Settings routes answer with the new snapshot, which the api hook puts
 * straight into the cache; the Host's “saved, not confirmed” answer reads the snapshot again and keeps the write
 * for 重试 (boot.ts `saveSettings`). The three project writes commit, then read their own block again (boot.ts
 * `projectWrite`). Failure words come from `api/error-text.ts` only (ruling 8).
 */
import { useCallback, useState } from 'react';
import type { CoreRouteSuffix, CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { committedValue, RouteError } from '../../api/client.js';
import { logReadError, projectWriteTextOf, settingsWriteTextOf } from '../../api/error-text.js';
import { useApi, useCheckedWrite, useSettingsWrite, type CheckedWrite } from '../../api/hooks.js';
import { isSettingsNotEffective } from '../../view-model/settings.js';

/** One write's state on the page (spec §5: one machine instead of a field set per block). `saved` is the
 *  “已保存 HH:MM · …” line; `pending` the input the Host stored but did not confirm, which 重试 sends again. */
export type WriteState = { busy: boolean; pending: unknown; saved: string; error: string };
export type Outcome = 'saved' | 'pending' | 'failed';
const IDLE: WriteState = { busy: false, pending: null, saved: '', error: '' };

const two = (n: number): string => String(n).padStart(2, '0');

/** “已保存 HH:MM · 〈what it means now〉” at the save's own local time. */
export function savedNow(consequence: string): string {
  const at = new Date();
  return `已保存 ${two(at.getHours())}:${two(at.getMinutes())} · ${consequence}`;
}

/** One settings route: `saved`, `pending` (after the snapshot was read again), or an `Error` with the page's words
 *  (an unknown Host reason is logged and never shown, spec §4). */
function useSettingSave(route: string): (input: unknown) => Promise<'saved' | 'pending'> {
  const { mutateAsync } = useSettingsWrite<unknown>(route);
  const { queryClient } = useApi();
  return async (input) => {
    try {
      await mutateAsync(input);
      return 'saved';
    } catch (error) {
      if (isSettingsNotEffective(error)) {
        await queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] === 'settings' || query.queryKey[0] === 'bootstrap' });
        return 'pending';
      }
      const text = settingsWriteTextOf(route, error);
      if (text === null) logReadError(error);
      throw new Error(text ?? '没有保存成功，可以重试');
    }
  };
}

export type SettingWrite = {
  /** The state of one row (a workspace key, a check key) or, with no key, of the whole block. */
  state(key?: string): WriteState;
  /** Sends one write; a success writes “已保存 HH:MM · consequence” (none for an empty consequence). */
  send(key: string, input: unknown, consequence: string): Promise<Outcome>;
  /** Back to idle (a field edited after a save, the other switch of a pair). */
  reset(key?: string): void;
};

/** A settings route's writes, each row (or the block) with its own busy / pending / saved / failed state. */
export function useSettingWrite(route: string): SettingWrite {
  const save = useSettingSave(route);
  const [states, setStates] = useState<Readonly<Record<string, WriteState>>>({});
  const patch = useCallback((key: string, next: Partial<WriteState>) =>
    setStates((prev) => ({ ...prev, [key]: { ...(prev[key] ?? IDLE), ...next } })), []);
  return {
    state: (key = '') => states[key] ?? IDLE,
    reset: (key = '') => patch(key, IDLE),
    send: async (key, input, consequence) => {
      patch(key, { busy: true, error: '' });
      try {
        if (await save(input) === 'pending') {
          patch(key, { busy: false, pending: input, saved: '' });
          return 'pending';
        }
        patch(key, { busy: false, pending: null, saved: consequence === '' ? '' : savedNow(consequence) });
        return 'saved';
      } catch (error) {
        patch(key, { busy: false, pending: null, saved: '', error: error instanceof Error ? error.message : String(error) });
        return 'failed';
      }
    },
  };
}

type ProjectRoute = 'autonomy-rules/update' | 'autonomy-rules/revoke' | 'projects/role-limits/set';
export type ProjectWrite = CheckedWrite<{ scope: CoreScope; input: unknown }, void>;

/**
 * A project write (boot.ts `projectWrite`): success is `committed`; then the block's own reads are read again
 * before the page goes on. A stale (`revision_conflict`) or vanished (`not_found`) row reads them first, so the
 * next click carries the new revisions, and then says so. The rule routes are graph writes with an empty
 * `expected` (the owner guards the revisions in `input`); the limits route is a plain post.
 */
export function useProjectWrite(route: ProjectRoute, reads: readonly CoreRouteSuffix[]): ProjectWrite {
  const { queryClient } = useApi();
  const reread = (scope: CoreScope) => queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] === 'core' && query.queryKey[1] === scope.projectId
      && reads.includes(query.queryKey[3] as CoreRouteSuffix),
  });
  return useCheckedWrite(async (client, { scope, input }) => {
    try {
      committedValue(route === 'projects/role-limits/set' ? await client.post(route, scope, input)
        : await client.write(route, scope, { input, meta: { requestId: globalThis.crypto.randomUUID(), expected: [] } }), route);
    } catch (error) {
      if (error instanceof RouteError && (error.code === 'revision_conflict' || error.code === 'not_found')) await reread(scope);
      throw new Error(projectWriteTextOf(route, error));
    }
    await reread(scope);
  }, { reread: false });
}
