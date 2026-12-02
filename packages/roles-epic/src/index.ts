import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'

export const name = 'dsh-workbench-roles-epic'
export const inject: readonly string[] = ['orchestrator', 'sessions', 'sessionController', 'agentPresets', 'dsh-workbench-graph']

export const Config = s.object({
  defaultPlanOnly: s.boolean().default(true)
    .description('Default Epic DAG creation mode requiring explicit confirmation before worker execution.'),
})

export type RolesEpicConfig = ReturnType<typeof Config>

/** M0 scaffold stub — M3 will add role presets, Epic DAG decomposition, read-only Ask (sessions.fork), and safepoint Intervene. */
export function apply(_ctx: Context, _config: RolesEpicConfig): void {
  // Intentionally empty in M0 scaffold.
}
