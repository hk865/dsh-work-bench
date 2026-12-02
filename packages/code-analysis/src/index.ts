import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'

export const name = 'dsh-workbench-code-analysis'
export const inject: readonly string[] = []

export const Config = s.object({
  cppLibraryPath: s.string().default('/usr/lib/llvm-18/lib/libclang.so.1')
    .description('Absolute path to libclang-18 shared library used by cpp-source-query.py via ctypes.CDLL.'),
})

export type CodeAnalysisConfig = ReturnType<typeof Config>

/** M0 scaffold stub — M1 will extract workspace analysis, Git capture, and duplicate detection. */
export function apply(_ctx: Context, _config: CodeAnalysisConfig): void {
  // Intentionally empty in M0 scaffold.
}
