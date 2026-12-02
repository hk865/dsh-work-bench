import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'

export const name = 'dsh-workbench-graph'
export const inject: readonly string[] = ['orchestrator', 'dsh-workbench-code-analysis']

export const Config = s.object({
  knowledgeDir: s.string().default('.workbench')
    .description('Relative directory in repository storing plaintext architecture, modules, and notes.'),
})

export type WorkbenchGraphConfig = ReturnType<typeof Config>

/** M0 scaffold stub — M2 will add .workbench/ sync, shared SQLite FTS5 trigram, gitBlobId staleness, and Scribe Observe. */
export function apply(_ctx: Context, _config: WorkbenchGraphConfig): void {
  // Intentionally empty in M0 scaffold.
}
