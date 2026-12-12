import { useMemo, useState } from 'react';
import type { CoreScope } from '@dsh-workbench/workbench-contracts/host-http';
import { readyValue, RouteError } from '../../api/client.js';
import { usePageQuery } from '../../api/hooks.js';
import type { WorkbenchPageName } from '../../api/query-keys.js';
import { moduleNamesOf, type TaskMapHoverRead } from '../../view-model/task-map.js';
import { asRecord, asText } from '../../view-model/values.js';
import { withoutPin, withPin, type MapPin } from './map-card.js';

/**
 * What the person does on a right panel's two maps that only that panel keeps (Main `hover`, `relHover`, `pins`,
 * `drill`, `aroot`, `asel`): the hovered node, the hovered relation of the detail, at most three pins, the level each
 * map was entered at (null: its whole tree), and the architecture map's selection (a node page can set it).
 */
export function useMapNodes() {
  const [hover, setHover] = useState<string | null>(null);
  const [relHover, setRelHover] = useState<string | null>(null);
  const [pins, setPins] = useState<MapPin[]>([]);
  const [drill, setDrill] = useState<Readonly<Record<MapPin['kind'], string | null>>>({ task: null, arch: null });
  const [asel, setAsel] = useState<string | null>(null);
  return useMemo(() => ({
    hover, relHover, pins, drill, asel, setHover, setRelHover, setAsel,
    pin: (kind: MapPin['kind'], id: string) => setPins((was) => withPin(was, kind, id)),
    unpin: (kind: MapPin['kind'], id: string) => setPins((was) => withoutPin(was, kind, id)),
    enter: (kind: MapPin['kind'], id: string | null) => setDrill((was) => ({ ...was, [kind]: id })),
  }), [hover, relHover, pins, drill, asel]);
}

export type MapNodes = ReturnType<typeof useMapNodes>;

/**
 * Each task's module name from `graph/hover` (lead 11-12, T-B10), read with the task map so a hover card reads
 * nothing. A Goal without an adopted plan answers `not_found` or `unavailable`: no names, the tree stays.
 */
export function useTaskModules(page: WorkbenchPageName, scope: CoreScope | null, goalId: string | null, on: boolean): (taskId: string) => string {
  const read = usePageQuery(page, { part: 'graph-hover', project: scope?.projectId ?? null, workspace: scope?.workspaceId ?? null,
    goal: on ? goalId : null }, async (client, signal): Promise<Readonly<Record<string, string>>> => {
    if (!on || scope === null || goalId === null) return {};
    try {
      const hover = readyValue<TaskMapHoverRead>(await client.post('graph/hover', scope,
        { goalRef: { aggregateType: 'Goal', projectId: scope.projectId, goalId } }, signal), 'graph/hover');
      const names = moduleNamesOf(hover);
      const out: Record<string, string> = {};
      for (const entry of Array.isArray(hover.tasks) ? hover.tasks : []) {
        const row = asRecord(entry);
        const name = names[asText(asRecord(row.module).moduleId)];
        if (name !== undefined) out[asText(asRecord(row.task).taskId)] = name;
      }
      return out;
    } catch (error) {
      if (error instanceof RouteError && (error.code === 'unavailable' || error.code === 'not_found')) return {};
      throw error;
    }
  });
  const names = read.data;
  return useMemo(() => (taskId: string) => names?.[taskId] ?? '', [names]);
}
