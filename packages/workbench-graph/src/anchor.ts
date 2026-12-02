import {
  computeKnowledgeDirFingerprint,
  isTrackedKnowledgePath,
  probeGitStatusV2,
} from './git-probe.js';
import type { KnowledgeProbeFn } from './reconcile-scheduler.js';

export type AnchorScope = 'knowledge' | 'workspace';
export type AnchorFreshness = 'current' | 'stale' | 'unknown';

export interface WorkspaceAnchor {
  readonly kind: 'git' | 'dir' | 'unknown';
  readonly scope: AnchorScope;
  readonly branch: string | null;
  readonly headOid: string | null;
  readonly worktreeDirty: boolean | null;
  readonly dirtyFingerprint?: string;
  readonly capturedAt: string;
}

export interface SnapshotAnchors {
  readonly workspace: WorkspaceAnchor;
  readonly knowledge: WorkspaceAnchor;
}

/** 构造无法确认当前状态或不可比时的未知锚点。 */
export function unknownAnchor(scope: AnchorScope, capturedAt = new Date().toISOString()): WorkspaceAnchor {
  return {
    kind: 'unknown',
    scope,
    branch: null,
    headOid: null,
    worktreeDirty: null,
    capturedAt,
  };
}

/**
 * 采集指定作用域的工作树版本锚点。
 * - `knowledge` 作用域仅关注受跟踪 `.workbench/` 路径，并在非 Git 或知识目录有未提交改动时计算目录指纹；
 * - `workspace` 作用域在 Git 探测截断（`truncated`）或非 Git 目录时保持保守 `null`/`unknown`，避免误判为干净。
 */
export async function captureWorkspaceAnchor(
  realRoot: string,
  scope: AnchorScope,
  options: { probeFn?: KnowledgeProbeFn; signal?: AbortSignal } = {},
): Promise<WorkspaceAnchor> {
  const probeFn = options.probeFn ?? probeGitStatusV2;
  const capturedAt = new Date().toISOString();
  const probe = await probeFn(realRoot, options.signal);

  if (probe.kind === 'git') {
    if (probe.truncated) {
      // Git 状态输出被截断时，脏路径列表不完整，严禁推断工作树干净或仅局部变更。
      return {
        kind: 'git',
        scope,
        branch: probe.head,
        headOid: probe.oid,
        worktreeDirty: null,
        capturedAt,
      };
    }

    const worktreeDirty =
      scope === 'knowledge'
        ? probe.dirtyPaths.some(isTrackedKnowledgePath)
        : probe.dirtyPaths.length > 0;

    let dirtyFingerprint: string | undefined;
    if (scope === 'knowledge' && worktreeDirty) {
      const fp = await computeKnowledgeDirFingerprint(realRoot, options.signal);
      if (fp !== null) {
        dirtyFingerprint = fp;
      }
    }

    return {
      kind: 'git',
      scope,
      branch: probe.head,
      headOid: probe.oid,
      worktreeDirty,
      ...(dirtyFingerprint !== undefined ? { dirtyFingerprint } : {}),
      capturedAt,
    };
  }

  if (probe.kind === 'not_git') {
    if (scope === 'knowledge') {
      // 非 Git 目录下，知识目录指纹可以反映 `.workbench/` 文件变更；但工作区源码范围仍无法覆盖。
      const fp = await computeKnowledgeDirFingerprint(realRoot, options.signal);
      if (fp !== null) {
        return {
          kind: 'dir',
          scope: 'knowledge',
          branch: null,
          headOid: null,
          worktreeDirty: null,
          dirtyFingerprint: fp,
          capturedAt,
        };
      }
    }
    return unknownAnchor(scope, capturedAt);
  }

  return unknownAnchor(scope, capturedAt);
}

/**
 * 依据记录时锚点与当前实盘锚点判断证据新鲜度：
 * - 分支切换、提交切换或“干净 <-> 脏”状态翻转一律判为 `stale`；
 * - 同分支同 OID 且均确认干净时判为 `current`；
 * - 均脏但缺少同范围指纹（如大仓 `workspace`）或任一状态未知时判为 `unknown`，避免假绿灯。
 */
export function evaluateAnchorFreshness(
  recorded: WorkspaceAnchor | null | undefined,
  current: WorkspaceAnchor | null | undefined,
): AnchorFreshness {
  if (
    !recorded
    || !current
    || recorded.kind === 'unknown'
    || current.kind === 'unknown'
    || recorded.scope !== current.scope
    || recorded.kind !== current.kind
  ) {
    return 'unknown';
  }

  if (recorded.kind === 'dir') {
    if (recorded.dirtyFingerprint && current.dirtyFingerprint) {
      return recorded.dirtyFingerprint === current.dirtyFingerprint ? 'current' : 'stale';
    }
    return 'unknown';
  }

  // Git 模式：先比较分支与 HEAD 提交 OID。
  if (recorded.branch !== current.branch || recorded.headOid !== current.headOid) {
    return 'stale';
  }
  if (recorded.worktreeDirty === null || current.worktreeDirty === null) {
    return 'unknown';
  }
  if (recorded.worktreeDirty !== current.worktreeDirty) {
    return 'stale';
  }
  if (!recorded.worktreeDirty && !current.worktreeDirty) {
    return 'current';
  }

  // 双方均处于脏工作树状态：仅当同范围内容指纹同时存在时才可判定一致或过期。
  if (recorded.dirtyFingerprint && current.dirtyFingerprint) {
    return recorded.dirtyFingerprint === current.dirtyFingerprint ? 'current' : 'stale';
  }
  return 'unknown';
}

/**
 * 核对扫描/分析窗口前后的两次锚点采样：
 * - 若分支、OID、`worktreeDirty` 或已知指纹在窗口内发生变化，返回未知锚点以防盖错版本戳；
 * - 若为 `git` 下的 `workspace` 均脏窗口且 `branch`/`headOid`/`worktreeDirty` 保持一致（无全仓指纹），保留 `before` 锚点以便后续识别切分支/提交失效。
 */
export function reconcileCaptureWindowAnchor(
  before: WorkspaceAnchor,
  after: WorkspaceAnchor,
): WorkspaceAnchor {
  if (
    before.kind === 'unknown'
    || after.kind === 'unknown'
    || before.kind !== after.kind
    || before.scope !== after.scope
  ) {
    return unknownAnchor(before.scope);
  }
  if (before.kind === 'dir') {
    return evaluateAnchorFreshness(before, after) === 'current'
      ? before
      : unknownAnchor(before.scope);
  }
  // Git 模式：分支、OID 或干净/脏状态翻转一律视为窗口漂移。
  if (
    before.branch !== after.branch
    || before.headOid !== after.headOid
    || before.worktreeDirty === null
    || after.worktreeDirty === null
    || before.worktreeDirty !== after.worktreeDirty
  ) {
    return unknownAnchor(before.scope);
  }
  if (before.worktreeDirty && before.dirtyFingerprint && after.dirtyFingerprint) {
    return before.dirtyFingerprint === after.dirtyFingerprint
      ? before
      : unknownAnchor(before.scope);
  }
  return before;
}

/** 安全反序列化历史快照中的锚点；旧格式或非法字段一律返回 `null`（按 `unknown` 处理）。 */
export function parseStoredAnchor(raw: unknown): WorkspaceAnchor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const kind = rec['kind'];
  const scope = rec['scope'];
  if (kind !== 'git' && kind !== 'dir' && kind !== 'unknown') return null;
  if (scope !== 'knowledge' && scope !== 'workspace') return null;

  const branch = rec['branch'] === null || typeof rec['branch'] === 'string' ? rec['branch'] : undefined;
  const headOid = rec['headOid'] === null || typeof rec['headOid'] === 'string' ? rec['headOid'] : undefined;
  const worktreeDirty =
    rec['worktreeDirty'] === null || typeof rec['worktreeDirty'] === 'boolean'
      ? rec['worktreeDirty']
      : undefined;
  if (branch === undefined || headOid === undefined || worktreeDirty === undefined) {
    return null;
  }

  const dirtyFingerprint =
    typeof rec['dirtyFingerprint'] === 'string' && rec['dirtyFingerprint'].length > 0
      ? rec['dirtyFingerprint']
      : undefined;
  const capturedAt =
    typeof rec['capturedAt'] === 'string' && rec['capturedAt'].length > 0
      ? rec['capturedAt']
      : new Date(0).toISOString();

  return {
    kind,
    scope,
    branch,
    headOid,
    worktreeDirty,
    ...(dirtyFingerprint !== undefined ? { dirtyFingerprint } : {}),
    capturedAt,
  };
}
