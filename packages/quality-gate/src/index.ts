import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'

export const name = 'dsh-workbench-quality-gate'
export const inject: readonly string[] = ['orchestrator', 'tools', 'dsh-workbench-code-analysis', 'dsh-workbench-graph']

export const Config = s.object({
  maxRetries: s.number().min(1).max(10).step(1).default(3)
    .description('Maximum deterministic pre-PR gate failures before escalating to person/reviewer.'),
})

export type QualityGateConfig = ReturnType<typeof Config>

/** M0 scaffold stub — M3 will wire tools/pre-execute & tools.guard pre-PR gating, independent Reviewer, and K3 side-effect check. */
export function apply(_ctx: Context, _config: QualityGateConfig): void {
  // Intentionally empty in M0 scaffold.
}
