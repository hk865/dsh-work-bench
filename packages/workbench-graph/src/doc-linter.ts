import { posix } from 'node:path';
import type { WorkspaceAnchor } from './anchor.js';
import type { NoteKindV1 } from './codec.js';

/** 确定性脏度严重级别：从干净、建议提示、推荐拉起书记整理到必须修复。 */
export type DriftSeverity = 'clean' | 'advisory' | 'recommended' | 'required';

/** P2 碎片化模块的两类客观处置建议：同目录聚集只压缩笔记，跨子目录且模块规模 >=10 时提示切分子模块。 */
export type ModuleHygieneSuggestion = 'compress_notes' | 'consider_split_module';

export interface DecodeErrorIssue {
  readonly path: string;
  readonly reason: string;
}

export interface BrokenAnchorIssue {
  readonly noteId: string;
  readonly path: string;
  readonly anchor: string;
  readonly reason: string;
}

export interface MissingBasisIssue {
  readonly noteId: string;
  readonly path: string;
  readonly missingPath: string;
}

export interface BasisAccessErrorIssue {
  readonly noteId: string;
  readonly path: string;
  readonly basisPath: string;
  readonly reason: 'too_large' | 'denied' | 'io_error';
}

export interface UnbaselinedBasisIssue {
  readonly noteId: string;
  readonly path: string;
  readonly basisPaths: readonly string[];
}

export interface ChangedBasisIssue {
  readonly noteId: string;
  readonly path: string;
  readonly kind: NoteKindV1;
  readonly changedPaths: readonly string[];
}

export interface OversizedNoteIssue {
  readonly noteId: string;
  readonly path: string;
  readonly bytes: number;
  readonly limitBytes: number;
}

export interface FragmentedModuleIssue {
  readonly moduleId: string;
  readonly noteCount: number;
  readonly totalBytes: number;
  readonly distinctSubdirs: number;
  readonly moduleSourceFileCount: number;
  readonly suggestion: ModuleHygieneSuggestion;
}

export interface FlowCoverageSummary {
  readonly totalFlowAndLinkNotes: number;
  readonly verifiedFlowAndLinkNotes: number;
  readonly staleFlowAndLinkNotes: number;
  readonly danglingFlowHops: number;
}

/** `supersedes` 替代链异常（成环或同作用域存在多个已核验竞争后继）。 */
export interface SupersedesIssue {
  readonly noteId: string;
  readonly path: string;
  readonly reason: string;
}

/** `lintKnowledge` 的可配置确定性阈值，所有默认值均有清晰工程语义。 */
export interface KnowledgeLintOptions {
  readonly lineRef?: string;
  /** P1：普通笔记变更达到推荐整理的最小条数（默认 3）。 */
  readonly minStaleNotes?: number;
  /** P1：普通笔记变更达到推荐整理的最小占比（默认 0.25）。 */
  readonly minStaleRatio?: number;
  /** P1：未归属任何模块的源码文件数阈值（默认 5）。 */
  readonly minUnownedFiles?: number;
  /** P2：单条笔记正文最大字节数（默认 4096）。 */
  readonly maxNoteBodyBytes?: number;
  /** P2：单模块最多关联笔记数（默认 12）。 */
  readonly maxModuleNotes?: number;
  /** P2：单模块聚合笔记最大字节数（默认 16384）。 */
  readonly maxModuleTotalBytes?: number;
  /** P2：`observed` 未复核一线草稿堆积提示阈值（默认 16）。 */
  readonly maxObservedNotes?: number;
}

/** 确定性知识库体检与脏度诊断单（零 LLM、零模糊加权）。 */
export interface KnowledgeDriftReport {
  readonly anchor: WorkspaceAnchor;
  readonly totalNotes: number;
  /** 标识源码文件图是否完成扫描；不可用时不掩盖 P0/P1 文本检查，仅标明源码覆盖缺口。 */
  readonly codeCoverageStatus: 'ready' | 'unavailable';
  /** 当存在 `import` 边笔记但窗口发生漂移/跳过快照核验时显式标注 `'skipped'`，避免误以为已确认边存在。 */
  readonly importEdgeCoverageStatus?: 'ready' | 'skipped';
  readonly p0Broken: {
    readonly catalogConflicts: number;
    readonly decodeErrors: readonly DecodeErrorIssue[];
    readonly brokenAnchors: readonly BrokenAnchorIssue[];
    readonly missingBasisFiles: readonly MissingBasisIssue[];
  };
  readonly p1Drift: {
    readonly changedBasisNotes: readonly ChangedBasisIssue[];
    /** 源码 blobSha 变更但公开导出声明指纹完全一致的轻量备注列表（不触发 P1 漂移与 LLM 唤醒）。 */
    readonly implOnlyBasisNotes?: readonly ChangedBasisIssue[];
    readonly unbaselinedBasisNotes: readonly UnbaselinedBasisIssue[];
    readonly basisAccessErrors: readonly BasisAccessErrorIssue[];
    readonly highPriorityStaleCount: number;
    readonly staleNoteRatio: number;
    readonly unownedSourceFiles: readonly string[];
    readonly unownedSourceDirs: readonly string[];
  };
  readonly p2Hygiene: {
    readonly oversizedNotes: readonly OversizedNoteIssue[];
    readonly fragmentedModules: readonly FragmentedModuleIssue[];
    readonly unverifiedObservedCount: number;
  };
  readonly flowCoverage: FlowCoverageSummary;
  readonly supersedesIssues?: readonly SupersedesIssue[];
  readonly severity: DriftSeverity;
  readonly triggeredRules: readonly string[];
}

export interface EvaluateKnowledgeDriftInput {
  readonly anchor: WorkspaceAnchor;
  readonly totalNotes: number;
  readonly codeCoverageStatus: 'ready' | 'unavailable';
  readonly importEdgeCoverageStatus?: 'ready' | 'skipped';
  readonly catalogConflicts: number;
  readonly decodeErrors: readonly DecodeErrorIssue[];
  readonly brokenAnchors: readonly BrokenAnchorIssue[];
  readonly missingBasisFiles: readonly MissingBasisIssue[];
  readonly changedBasisNotes: readonly ChangedBasisIssue[];
  readonly implOnlyBasisNotes?: readonly ChangedBasisIssue[];
  readonly unbaselinedBasisNotes: readonly UnbaselinedBasisIssue[];
  readonly basisAccessErrors: readonly BasisAccessErrorIssue[];
  readonly unownedSourceFiles: readonly string[];
  readonly unownedSourceDirs: readonly string[];
  readonly oversizedNotes: readonly OversizedNoteIssue[];
  readonly fragmentedModules: readonly FragmentedModuleIssue[];
  readonly unverifiedObservedCount: number;
  readonly flowCoverage: FlowCoverageSummary;
  readonly supersedesIssues?: readonly SupersedesIssue[];
  readonly options?: KnowledgeLintOptions;
}

const HIGH_PRIORITY_KINDS = new Set<NoteKindV1>(['decision', 'flow', 'link']);

function pathBelongsToModule(relPath: string, modulePaths: readonly string[]): boolean {
  const normalized = posix.normalize(relPath);
  for (const rawPrefix of modulePaths) {
    const prefix = posix.normalize(rawPrefix.replace(/\/+$/, ''));
    if (prefix === '.' || normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 严格按“本模块归属源码子目录分布 >= 2 且模块源码文件数 >= 10”区分切分与压缩：
 * 外部文档（如 `docs/PRD.md`）不计入模块内部子目录统计，防止小模块因引用外部文档而误报拆树。
 */
export function classifyFragmentedModule(
  basisPathsByNote: readonly (readonly string[])[],
  modulePaths: readonly string[],
  moduleSourceFileCount: number,
): { distinctSubdirs: number; suggestion: ModuleHygieneSuggestion } {
  const dirs = new Set<string>();
  for (const paths of basisPathsByNote) {
    for (const rel of paths) {
      const normalized = posix.normalize(rel);
      if (modulePaths.length > 0 && !pathBelongsToModule(normalized, modulePaths)) {
        continue;
      }
      dirs.add(posix.dirname(normalized));
    }
  }

  const shouldSplit = dirs.size >= 2 && moduleSourceFileCount >= 10;
  return {
    distinctSubdirs: dirs.size,
    suggestion: shouldSplit ? 'consider_split_module' : 'compress_notes',
  };
}

/**
 * 纯布尔谓词归约器：严格按照 P0 > P1 > P2 优先级判定脏度级别，并确保每项 `advisory`/`recommended`/`required` 均有对应规则名。
 */
export function evaluateKnowledgeDrift(
  input: EvaluateKnowledgeDriftInput,
): KnowledgeDriftReport {
  const minStaleNotes = input.options?.minStaleNotes ?? 3;
  const minStaleRatio = input.options?.minStaleRatio ?? 0.25;
  const minUnownedFiles = input.options?.minUnownedFiles ?? 5;
  const maxObservedNotes = input.options?.maxObservedNotes ?? 16;

  const highPriorityStaleCount = input.changedBasisNotes.filter(note =>
    HIGH_PRIORITY_KINDS.has(note.kind),
  ).length;
  const staleNoteRatio =
    input.totalNotes > 0 ? input.changedBasisNotes.length / input.totalNotes : 0;

  const triggeredRules: string[] = [];

  // P0：事实硬损坏（目录冲突 / 笔记解码失败 / 断链锚点 / 依据文件丢失）。
  if (input.catalogConflicts > 0) triggeredRules.push('p0:catalog_conflicts');
  if (input.decodeErrors.length > 0) triggeredRules.push('p0:decode_errors');
  if (input.brokenAnchors.length > 0) triggeredRules.push('p0:broken_anchors');
  if (input.missingBasisFiles.length > 0) triggeredRules.push('p0:basis_missing');

  const hasP0 = triggeredRules.length > 0;

  // P1：依据漂移、访问异常、缺失基线与未归属源码膨胀。
  let hasRecommendedP1 = false;
  if (highPriorityStaleCount >= 1) {
    triggeredRules.push('p1:high_priority_basis_changed');
    hasRecommendedP1 = true;
  }
  if (input.changedBasisNotes.length >= minStaleNotes && staleNoteRatio >= minStaleRatio) {
    triggeredRules.push('p1:stale_ratio_exceeded');
    hasRecommendedP1 = true;
  }
  if (input.unownedSourceDirs.length >= 1) {
    triggeredRules.push('p1:unowned_source_dir');
    hasRecommendedP1 = true;
  }
  if (input.unownedSourceFiles.length >= minUnownedFiles) {
    triggeredRules.push('p1:unowned_source_files');
    hasRecommendedP1 = true;
  }
  if (input.basisAccessErrors.length > 0) {
    triggeredRules.push('p1:basis_access_error');
    hasRecommendedP1 = true;
  }
  if (!hasRecommendedP1 && input.changedBasisNotes.length > 0) {
    triggeredRules.push('p1:minor_basis_changed');
  }
  if (input.unbaselinedBasisNotes.length > 0) {
    triggeredRules.push('p1:basis_unbaselined');
  }
  if (input.supersedesIssues && input.supersedesIssues.length > 0) {
    triggeredRules.push('p1:supersedes_issues');
    hasRecommendedP1 = true;
  }

  // P2：上下文卫生（任意超长笔记统一记录 p2:oversized_notes，避免 advisory 空规则）。
  let hasP2 = false;
  if (input.oversizedNotes.length > 0) {
    triggeredRules.push('p2:oversized_notes');
    hasP2 = true;
  }
  if (input.fragmentedModules.length >= 1) {
    triggeredRules.push('p2:fragmented_modules');
    hasP2 = true;
  }
  if (input.unverifiedObservedCount >= maxObservedNotes) {
    triggeredRules.push('p2:observed_backlog');
    hasP2 = true;
  }

  let severity: DriftSeverity;
  if (hasP0) {
    severity = 'required';
  } else if (hasRecommendedP1) {
    severity = 'recommended';
  } else if (
    hasP2
    || input.changedBasisNotes.length > 0
    || input.unbaselinedBasisNotes.length > 0
  ) {
    severity = 'advisory';
  } else {
    severity = 'clean';
  }

  return {
    anchor: input.anchor,
    totalNotes: input.totalNotes,
    codeCoverageStatus: input.codeCoverageStatus,
    ...(input.importEdgeCoverageStatus ? { importEdgeCoverageStatus: input.importEdgeCoverageStatus } : {}),
    p0Broken: {
      catalogConflicts: input.catalogConflicts,
      decodeErrors: input.decodeErrors,
      brokenAnchors: input.brokenAnchors,
      missingBasisFiles: input.missingBasisFiles,
    },
    p1Drift: {
      changedBasisNotes: input.changedBasisNotes,
      ...(input.implOnlyBasisNotes && input.implOnlyBasisNotes.length > 0 ? { implOnlyBasisNotes: input.implOnlyBasisNotes } : {}),
      unbaselinedBasisNotes: input.unbaselinedBasisNotes,
      basisAccessErrors: input.basisAccessErrors,
      highPriorityStaleCount,
      staleNoteRatio,
      unownedSourceFiles: input.unownedSourceFiles,
      unownedSourceDirs: input.unownedSourceDirs,
    },
    p2Hygiene: {
      oversizedNotes: input.oversizedNotes,
      fragmentedModules: input.fragmentedModules,
      unverifiedObservedCount: input.unverifiedObservedCount,
    },
    flowCoverage: input.flowCoverage,
    ...(input.supersedesIssues && input.supersedesIssues.length > 0 ? { supersedesIssues: input.supersedesIssues } : {}),
    severity,
    triggeredRules,
  };
}
