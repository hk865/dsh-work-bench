import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'

export const name = 'dsh-workbench-ui'
export const inject: readonly string[] = ['orchestrator', 'webServer', 'dsh-workbench-graph', 'dsh-workbench-roles-epic', 'dsh-workbench-quality-gate']

export const Config = s.object({
  routePrefix: s.string().default('/workbench')
    .description('Dedicated webServer prefix (cannot collide with dsh-superagent /orchestrator).'),
})

export type WorkbenchUiConfig = ReturnType<typeof Config>

/** M0 scaffold stub — M4 will mount /workbench aggregated JSON + SSE endpoints and dsh.client UI slots. */
export function apply(_ctx: Context, _config: WorkbenchUiConfig): void {
  // Intentionally empty in M0 scaffold.
}
