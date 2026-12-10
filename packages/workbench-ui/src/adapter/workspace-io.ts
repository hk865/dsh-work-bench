/**
 * `@dsh-workbench/workbench-ui` 受工作区边界保护的文件读写、列举与 Git 状态采集工具。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectFileGraphV1 } from '@dsh-workbench/code-analysis';
import type { GateRunRecord, UnknownCallReviewRecord } from '@dsh-workbench/quality-gate';
import type {
  EpicDagNode,
  EpicNodeDisposition,
  EpicNodeRun,
  EpicNodeStatus,
  EpicRecord,
  EpicStatus,
  RolesEpicService,
} from '@dsh-workbench/roles-epic';
import type {
  KnowledgeDriftReport,
  LoadedArchitectureCatalog,
  ModuleFileV1,
  SemanticFlowRecord,
  SemanticLinkRecord,
} from '@dsh-workbench/workbench-graph';
import type {
  AdoptedArchitecture,
  ModuleDefinition,
} from '../contracts/architecture-catalog.js';
import type {
  CodeGraphEdge,
  CodeGraphNode,
  ObservedCaptureRef,
} from '../contracts/architecture-inspection.js';
import type { ArchitectureObservationStateV1 } from '../contracts/architecture-observation.js';
import type {
  ArchitectureFileHitV1,
  ArchitectureFindResultV1,
  ArchitectureGroupV1,
  ArchitectureModuleHitV1,
  ArchitectureWorkScopeV1,
} from '../contracts/architecture-search.js';
import type { VersionPin } from '../contracts/core/identity.js';
import type {
  DecisionOptionV1,
  DecisionSourceV1,
  DecisionSubjectV1,
  NoticeCategoryV1,
  NoticePositionV1,
} from '../contracts/goal-decisions.js';
import type { CoreScope } from '../contracts/host-http.js';
import type { KnowledgeCommitStatus } from '../contracts/knowledge.js';
import {
  isSemanticRelation,
  type LinkEndRequestV1,
  type LinkEvidenceStoredV1,
  type LinkVerificationV1,
  type NoteAnchorV1,
  type SemanticRelationV1,
} from '../contracts/note.js';
import type {
  AcceptanceObligation,
  Disposition,
  Phase,
  PlanRevisionSnapshot,
  PlanStage,
  PlanTaskAssignment,
  RuntimeTask,
  TaskDispositionChangeV1,
} from '../contracts/plan.js';
import type { PlatformDutyV1 } from '../contracts/platform-duty.js';
import type { QueryJobRef, QueryRoundKind } from '../contracts/query-job.js';
import type { RoleLineDutyV1 } from '../contracts/role-line-duties.js';
import { ROLE_LINE_DEFAULT_LIMITS, ROLE_LINE_DUTIES } from '../contracts/role-line-duties.js';
import type { SemanticEndV1, SemanticFlowStepV1, SemanticFlowV1, SemanticLinkV1 } from '../contracts/semantic-layer.js';
import type { TaskGraph, TaskRow } from '../contracts/task-graph.js';
import type {
  LineControlV1,
  LineNameV1,
  LineOwnStateV1,
  LineRowV1,
  LineStatusV1,
  WorkLineDetailV1,
  WorkLineListV1,
} from '../contracts/work-line.js';
import type { UncommittedFileV1 } from '../contracts/workspace-files.js';

import {
  buildDefaultRoleLimits,
  cursorFromIso,
  dutyForRoleName,
  dutyTitleCn,
  gateFeedbackText,
  makeGoalRef,
  mapEpicToDisplayPhase,
  mapNodeStatusToPhase,
  MAX_LIST_FILES,
  MAX_READ_FILE_BYTES,
  nodeSummaryText,
  presetSessionId,
  sha256Hex,
  SKIP_WALK_DIRS,
  type CachedFileGraph,
  type UiCommandRun,
  type UiRequestRound,
  type UiRequestThread,
  type UiRuleRecord,
  type WorkspaceRegistration,
} from './shared.js';

const execFileAsync = promisify(execFile);

/** 安全解析并校验相对路径严格位于工作区真实根目录内。 */
export async function resolveWorkspacePathSafe(
  workspaceRoot: string,
  relPath: string,
): Promise<{ realRoot: string; targetPath: string; relPosix: string }> {
  const realRoot = await realpath(path.resolve(workspaceRoot));
  const normalized = path.posix.normalize(relPath.replaceAll('\\', '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error('非法工作区相对路径');
  }
  const candidate = path.resolve(realRoot, normalized);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (candidate !== realRoot && !candidate.startsWith(rootWithSep)) {
    throw new Error('路径超出工作区根目录');
  }
  return { realRoot, targetPath: candidate, relPosix: normalized };
}

/** 递归枚举工作区代码/知识文件清单（受大小和跳过目录限制，永不越界）。 */
export async function listWorkspaceFilesSafe(
  workspaceRoot: string,
): Promise<{ paths: string[]; partial: boolean }> {
  const realRoot = await realpath(path.resolve(workspaceRoot));
  const paths: string[] = [];
  let partial = false;

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    if (paths.length >= MAX_LIST_FILES) {
      partial = true;
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (paths.length >= MAX_LIST_FILES) {
        partial = true;
        return;
      }
      if (SKIP_WALK_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(abs, rel);
      } else if (ent.isFile()) {
        paths.push(rel);
      }
    }
  };

  await walk(realRoot, '');
  return { paths, partial };
}

/** 从指定提交读取文本，包括工作树中已删除的文件。 */
export async function readWorkspaceGitFileSafe(
  workspaceRoot: string,
  relPath: string,
  commit: string,
): Promise<{ path: string; content: string; bytes: number; readAt: string }> {
  if (commit !== 'HEAD' && !/^[0-9a-f]{7,64}$/i.test(commit)) {
    throw new Error('非法 Git 版本');
  }
  const parts = relPath.split('/');
  const normalizedRel = path.posix.normalize(relPath);
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')
    || parts.includes('..') || parts.some((part) => part.toLowerCase() === '.git')
    || normalizedRel === '.' || normalizedRel.endsWith('/')) {
    throw new Error('非法工作区相对路径');
  }
  let buf: Buffer;
  try {
    const { stdout } = await execFileAsync('git', ['show', `${commit}:${normalizedRel}`], {
      cwd: workspaceRoot,
      encoding: 'buffer',
      maxBuffer: MAX_READ_FILE_BYTES + 65536,
      timeout: 10_000,
    });
    buf = stdout;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('文件超过大小上限');
    }
    throw new Error('指定提交中未找到文件');
  }
  if (buf.byteLength > MAX_READ_FILE_BYTES) throw new Error('文件超过大小上限');
  if (buf.includes(0)) throw new Error('不支持二进制文件');
  return { path: normalizedRel, content: buf.toString('utf8'), bytes: buf.byteLength, readAt: new Date().toISOString() };
}

/** 读取单个工作区文件内容及摘要。 */
export async function readWorkspaceFileSafe(
  workspaceRoot: string,
  relPath: string,
): Promise<{
  path: string;
  content: string;
  digest: string;
  digestBasis: 'decoded_utf8';
  sizeBytes: number;
  readAt: string;
}> {
  const { realRoot, targetPath, relPosix } = await resolveWorkspacePathSafe(workspaceRoot, relPath);
  const st = await lstat(targetPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('目标不是普通文件');
  }
  const targetReal = await realpath(targetPath);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!targetReal.startsWith(rootWithSep)) {
    throw new Error('路径符号链接越界');
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    throw new Error(`文件过大（超过 ${MAX_READ_FILE_BYTES} 字节）`);
  }
  const raw = await readFile(targetReal);
  const content = raw.toString('utf8');
  return {
    path: relPosix,
    content,
    digest: sha256Hex(content),
    digestBasis: 'decoded_utf8',
    sizeBytes: raw.byteLength,
    readAt: new Date().toISOString(),
  };
}

/** 安全保存工作区文件（支持乐观摘要校验 `expectedDigest`）。 */
export async function saveWorkspaceFileSafe(
  workspaceRoot: string,
  relPath: string,
  content: string,
  expectedDigest?: string | null,
): Promise<{ path: string; digest: string; sizeBytes: number; savedAt: string }> {
  const { targetPath, relPosix } = await resolveWorkspacePathSafe(workspaceRoot, relPath);
  if (typeof expectedDigest === 'string' && expectedDigest.length > 0) {
    try {
      const prev = await readFile(targetPath, 'utf8');
      if (sha256Hex(prev) !== expectedDigest) {
        const err = new Error('文件已被外部修改，请重新加载');
        (err as Error & { code?: string }).code = 'revision_conflict';
        throw err;
      }
    } catch (e) {
      if ((e as Error & { code?: string }).code === 'revision_conflict') throw e;
    }
  }
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, 'utf8');
  return {
    path: relPosix,
    digest: sha256Hex(content),
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    savedAt: new Date().toISOString(),
  };
}

/** 运行只读或提交型 git 命令。 */
export async function execGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '' };
  }
}

/** 查询工作区未提交文件增删行数，构造符合 `UncommittedFilesV1` 的结果。 */
export async function collectGitUncommitted(
  workspaceRoot: string,
  requestedPaths?: readonly string[],
): Promise<
  | { repository: 'not_git' }
  | { repository: 'git'; head: string; files: UncommittedFileV1[] }
> {
  const headRes = await execGit(workspaceRoot, ['rev-parse', 'HEAD']);
  if (!headRes.ok) {
    return { repository: 'not_git' };
  }
  const head = headRes.stdout.trim();
  const numstatRes = await execGit(workspaceRoot, ['diff', '--numstat', 'HEAD']);
  const statusRes = await execGit(workspaceRoot, ['status', '--porcelain=v1']);
  const countsByPath = new Map<string, { added: number; deleted: number } | null>();

  if (numstatRes.ok) {
    for (const line of numstatRes.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? null : Number.parseInt(parts[0]!, 10);
      const deleted = parts[1] === '-' ? null : Number.parseInt(parts[1]!, 10);
      const filePath = parts[2]!;
      countsByPath.set(
        filePath,
        added !== null && deleted !== null ? { added, deleted } : null,
      );
    }
  }

  if (statusRes.ok) {
    for (const line of statusRes.stdout.split('\n')) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3).trim();
      if (code === '??' && rel && !countsByPath.has(rel)) {
        countsByPath.set(rel, { added: 1, deleted: 0 });
      }
    }
  }

  const targetList =
    requestedPaths && requestedPaths.length > 0
      ? requestedPaths
      : [...countsByPath.keys()];

  const files: UncommittedFileV1[] = targetList.map((p) => {
    if (countsByPath.has(p)) {
      return { path: p, state: 'uncommitted', lines: countsByPath.get(p)! };
    }
    return { path: p, state: 'clean' };
  });

  return { repository: 'git', head, files };
}

/** 读取 `.workbench` 知识目录在 git 中的提交状态，投影为 `KnowledgeCommitStatus`。 */
export async function collectKnowledgeGitStatus(
  workspaceRoot: string,
  localOnly: boolean,
): Promise<KnowledgeCommitStatus> {
  const branchRes = await execGit(workspaceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'local';
  const statusRes = await execGit(workspaceRoot, ['status', '--porcelain=v1', '--', '.workbench']);
  if (!statusRes.ok) {
    return { branch, dirty: 0, files: 0, localOnly };
  }
  const lines = statusRes.stdout
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 3 && !l.includes('.workbench/local/'));
  return {
    branch,
    dirty: lines.length,
    files: lines.length,
    localOnly,
  };
}

