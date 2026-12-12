/**
 * 向后兼容重导出层：双轨 Eval 轨迹重建与脱敏导出器现已统一收归 `@dsh-workbench/quality-gate`。
 * 保留固定为 `RunStepV1` 的函数签名与类型别名，确保既有 UI 调用方零破坏升级。
 */
import {
  exportEpicEvalBundle as qualityGateExportEpicEvalBundle,
  formatEvalBundleJsonl as qualityGateFormatEvalBundleJsonl,
  type EpicEvalBundle as QualityGateEpicEvalBundle,
  type EvalAttemptTrajectory as QualityGateEvalAttemptTrajectory,
  type ExportEpicEvalDeps as QualityGateExportEpicEvalDeps,
  type ExportEpicEvalInput,
} from '@dsh-workbench/quality-gate';
import type { RunStepV1 } from '@dsh-workbench/workbench-contracts/run-steps';

export {
  extractSkillCandidatesFromEvidence,
  redactSecretText,
  type EpicEvalMetrics,
  type EvalDiffFileStat,
  type EvalRunStepLike,
  type EvalSkillCandidate,
  type EvalTrajectoryEvent,
  type ExportEpicEvalInput,
  type SkillCandidateEvidenceInput,
} from '@dsh-workbench/quality-gate';

export type EvalAttemptTrajectory = QualityGateEvalAttemptTrajectory<RunStepV1>;
export type EpicEvalBundle = QualityGateEpicEvalBundle<RunStepV1>;
export type ExportEpicEvalDeps = QualityGateExportEpicEvalDeps<RunStepV1>;

export function exportEpicEvalBundle(
  deps: ExportEpicEvalDeps,
  input: ExportEpicEvalInput,
): Promise<EpicEvalBundle> {
  return qualityGateExportEpicEvalBundle<RunStepV1>(deps, input);
}

export function formatEvalBundleJsonl(bundle: EpicEvalBundle): string {
  return qualityGateFormatEvalBundleJsonl<RunStepV1>(bundle);
}
