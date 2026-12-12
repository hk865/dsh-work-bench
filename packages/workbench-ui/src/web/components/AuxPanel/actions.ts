/**
 * The right panel's writes (boot.ts:2454-2512): `files/save`, `commands/start`, `commands/stop`. A success reads the
 * project again (the write hook). The failure text is the old one: a stale save keeps its `source_stale` code
 * for the conflict bar and reads the project again first (仍然保存 needs the disk's new digest).
 */
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { RouteError } from '../../api/client.js';
import { commandWriteTextOf, writeTextOf } from '../../api/error-text.js';
import { useApi, usePlainWrite } from '../../api/hooks.js';

/** A failed save: the disk moved on (`conflict`), or the write's page text. */
export type SaveOutcome = { ok: true } | { ok: false; conflict: boolean; text: string };

export function useSaveFile(scope: CoreScope | null) {
  const { hub } = useApi();
  const write = usePlainWrite<unknown>('files/save', ['ready']);
  return async (path: string, content: string, expectedRevision: string): Promise<SaveOutcome> => {
    if (scope === null) return { ok: false, conflict: false, text: writeTextOf(new Error('no navigation scope')) };
    try {
      await write.mutateAsync({ scope, input: { path, expectedRevision, content } });
      return { ok: true };
    } catch (error) {
      if (error instanceof RouteError && error.code === 'source_stale') {
        hub.refetchProject(scope.projectId);
        return { ok: false, conflict: true, text: '' };
      }
      return { ok: false, conflict: false, text: writeTextOf(error) };
    }
  };
}

/** `commands/start` answers the handle's id; `commands/stop` takes it. A failure is the command write text. */
export function useCommandWrites(scope: CoreScope | null) {
  const start = usePlainWrite<{ commandId: string }>('commands/start', ['ready']);
  const stop = usePlainWrite<unknown>('commands/stop', ['ready']);
  const fail = (error: unknown) => ({ ok: false as const, text: commandWriteTextOf(error) });
  return {
    async start(row: { command: string; cwd: string; timeoutMs: number }): Promise<{ ok: true; commandId: string } | { ok: false; text: string }> {
      if (scope === null) return fail(new Error('no navigation scope'));
      try {
        const value = await start.mutateAsync({
          scope, input: { requestId: globalThis.crypto.randomUUID(), command: row.command, cwd: row.cwd, timeoutMs: row.timeoutMs },
        });
        return { ok: true, commandId: value.commandId };
      } catch (error) {
        return fail(error);
      }
    },
    async stop(commandId: string): Promise<{ ok: true } | { ok: false; text: string }> {
      if (scope === null) return fail(new Error('no navigation scope'));
      try {
        await stop.mutateAsync({ scope, input: { commandId } });
        return { ok: true };
      } catch (error) {
        return fail(error);
      }
    },
  };
}
