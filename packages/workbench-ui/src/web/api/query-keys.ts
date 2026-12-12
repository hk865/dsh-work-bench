/**
 * The cache keys of every Host read (foundation §3.5). The first element is the family `invalidation.ts`
 * reads; a core read keeps its `projectId` second so a project's notices find it. `input` is part of the key
 * (TanStack hashes it as stable JSON), so the same input is the same cached read.
 */
import type { CoreRouteSuffix, CoreScope, WorkbenchPage } from '@dsh-workbench/workbench-contracts/host-http';
import type { SettingsRouteSuffix } from './client.js';

export type WorkbenchPageName = WorkbenchPage['page'];

export const qk = {
  bootstrap: () => ['bootstrap'] as const,
  settings: (route: SettingsRouteSuffix, input: unknown) => ['settings', route, input] as const,
  /** One read of one core route. A read that takes `not_found` as the value `null` (`orNull`) has its own key,
   * so it never shares a cached answer with the plain read of the same route and input (lead ruling 12-01). */
  core: (scope: CoreScope, route: CoreRouteSuffix, input: unknown, orNull = false) => (orNull
    ? ['core', scope.projectId, scope.workspaceId, route, input, 'orNull'] as const
    : ['core', scope.projectId, scope.workspaceId, route, input] as const),
  /** One composite read of a page (several routes in one query function). */
  page: (page: WorkbenchPageName, params: Readonly<Record<string, string | null>>) => ['page', page, params] as const,
};
