/**
 * `@dsh-workbench/workbench-server` 运行期执行步骤记录与 `.workbench/local/run-steps/` JSONL 持久化存储。
 * - 按 `(workspaceRoot, runId)` 隔离内存索引，防止多工作区串号；
 * - 支持将早于 attempt 登记的 `session:<sessionId>` 临时步骤自动迁移至正式 `runId`；
 * - 落盘前执行密钥脱敏、逐级目录句柄锚定（`O_DIRECTORY | O_NOFOLLOW` + 拒绝软链）与单 run 步数上限裁剪，读取时逐行容错跳过损坏尾部。
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import * as path from 'node:path';
import { redactSecretText } from '@dsh-workbench/quality-gate';
import type { RolesEpicService } from '@dsh-workbench/roles-epic';
import type { ChangeKind } from '@dsh-workbench/workbench-contracts/host-http';
import type { RunStepsSummaryV1, RunStepV1 } from '@dsh-workbench/workbench-contracts/run-steps';
import type { DistributiveOmit } from './shared.js';

const MAX_STEPS_PER_RUN = 500;
const DIR_OPEN_FLAGS =
  fsConstants.O_RDONLY
  | (typeof fsConstants.O_DIRECTORY === 'number' ? fsConstants.O_DIRECTORY : 0)
  | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

function scopeRootKey(workspaceRoot?: string): string {
  return workspaceRoot ? path.resolve(workspaceRoot) : '';
}

function scopedKey(workspaceRoot: string | undefined, id: string): string {
  return `${scopeRootKey(workspaceRoot)}\0${id}`;
}

function stepCallIdOf(step: Partial<RunStepV1> | RunStepV1): string | undefined {
  return 'callId' in step && typeof step.callId === 'string' ? step.callId : undefined;
}

function safeRunStepFilename(runId: string): string | null {
  const safe = runId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+$/, 'run');
  if (!safe || safe === '.' || safe === '..') return null;
  return `${safe}.jsonl`;
}

function isSymlinkIfExistsSync(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch (err) {
    if ((err as { code?: string })?.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * 逐级打开并锚定 `<workspaceRoot>/.workbench/local/run-steps` 目录句柄（拒绝任何一级符号链接与工作区逃逸），
 * 在回调内安全执行只读或落盘操作后统一释放全部文件描述符。
 */
function withPinnedRunStepsDir<T>(
  workspaceRoot: string,
  opts: { create: boolean },
  fn: (pinnedDirPath: string) => T,
): T | null {
  const fds: number[] = [];
  try {
    const realRoot = realpathSync(path.resolve(workspaceRoot));
    const rootFd = openSync(realRoot, DIR_OPEN_FLAGS);
    fds.push(rootFd);
    let currentBase = process.platform === 'linux' ? `/proc/self/fd/${rootFd}` : realRoot;
    let currentReal = realRoot;

    for (const segment of ['.workbench', 'local', 'run-steps'] as const) {
      const childPath = path.join(currentBase, segment);
      try {
        const existing = lstatSync(childPath);
        if (existing.isSymbolicLink() || !existing.isDirectory()) return null;
      } catch (err) {
        if ((err as { code?: string })?.code !== 'ENOENT') return null;
        if (!opts.create) return null;
        mkdirSync(childPath, { mode: 0o700 });
      }
      const childFd = openSync(childPath, DIR_OPEN_FLAGS);
      fds.push(childFd);
      const fdPath = process.platform === 'linux' ? `/proc/self/fd/${childFd}` : childPath;
      const fdStat = fstatSync(childFd);
      const pathStat = lstatSync(childPath);
      const realChild = realpathSync(fdPath);
      if (
        pathStat.isSymbolicLink()
        || !fdStat.isDirectory()
        || fdStat.dev !== pathStat.dev
        || fdStat.ino !== pathStat.ino
        || !realChild.startsWith(realRoot + path.sep)
      ) {
        return null;
      }
      currentBase = fdPath;
      currentReal = realChild;
    }

    if (!currentReal.startsWith(realRoot + path.sep)) return null;
    return fn(currentBase);
  } catch {
    return null;
  } finally {
    for (let i = fds.length - 1; i >= 0; i -= 1) {
      try {
        closeSync(fds[i]!);
      } catch {
        // 忽略释放异常。
      }
    }
  }
}

function redactBoundedTextField(val: unknown): unknown {
  if (!val || typeof val !== 'object') return val;
  const obj = val as { text?: unknown; truncated?: unknown };
  if (typeof obj.text !== 'string') return val;
  return { ...obj, text: redactSecretText(obj.text), truncated: Boolean(obj.truncated) };
}

function sanitizeStepSecrets(step: RunStepV1): RunStepV1 {
  const cloned: Record<string, unknown> = { ...step };
  if (typeof cloned['error'] === 'string') {
    cloned['error'] = redactSecretText(cloned['error']);
  } else if (cloned['error'] && typeof cloned['error'] === 'object') {
    const errObj = cloned['error'] as { code?: unknown; message?: unknown };
    if (errObj.message && typeof errObj.message === 'object') {
      cloned['error'] = { ...errObj, message: redactBoundedTextField(errObj.message) };
    }
  }
  for (const field of ['text', 'command', 'stdout', 'stderr', 'target'] as const) {
    if (cloned[field] && typeof cloned[field] === 'object') {
      cloned[field] = redactBoundedTextField(cloned[field]);
    }
  }
  return cloned as unknown as RunStepV1;
}

function recomputeSummary(steps: readonly RunStepV1[], live: boolean): RunStepsSummaryV1 {
  const firstStep = steps[0]!;
  const lastStep = steps[steps.length - 1]!;
  const firstTs = 'startedAt' in firstStep ? firstStep.startedAt : firstStep.at;
  const lastTs = 'startedAt' in lastStep ? lastStep.startedAt : lastStep.at;
  return {
    startedAt: firstTs,
    lastAt: lastTs,
    live,
    reads: steps.filter((s) => s.kind === 'read' && s.status === 'done').length,
    changedFiles: {
      definite: steps.filter((s) => s.kind === 'edit' && s.status === 'done').length,
      possible: 0,
      possiblyIncomplete: false,
    },
    commands: steps.filter((s) => s.kind === 'command').length,
  };
}

export class RunStepStore {
  private readonly runSteps = new Map<string, { steps: RunStepV1[]; summary: RunStepsSummaryV1 }>();
  private readonly runIdBySession = new Map<string, string>();

  constructor(
    private readonly deps: {
      persistUiState?: boolean;
      resolveStorageRoot?: (workspaceRoot: string) => string | null;
      rolesEpic?: RolesEpicService;
      resolveRolesEpic?: () => RolesEpicService | undefined;
      emitChange?: (projectId: string, kinds: readonly ChangeKind[]) => void;
    } = {},
  ) {}

  private getRolesEpic(): RolesEpicService | undefined {
    return this.deps.resolveRolesEpic?.() ?? this.deps.rolesEpic;
  }

  private resolveStorageRoot(workspaceRoot: string): string | null {
    try {
      return this.deps.resolveStorageRoot ? this.deps.resolveStorageRoot(workspaceRoot) : workspaceRoot;
    } catch {
      // Disk persistence is best-effort. Keep the in-memory entry if storage is unavailable.
      return null;
    }
  }

  /** 将 sessionId 与正式 runId 绑定，并迁移此前落入 `session:<sessionId>` 临时桶的步骤与磁盘文件。 */
  bindSessionRun(sessionId: string, runId: string, workspaceRoot?: string): void {
    if (!sessionId || !runId) return;
    this.runIdBySession.set(scopedKey(workspaceRoot, sessionId), runId);
    const provisionalId = `session:${sessionId}`;
    if (provisionalId === runId) return;

    const provisionalBucket = this.readRawEntry(provisionalId, workspaceRoot);
    if (!provisionalBucket || provisionalBucket.steps.length === 0) return;

    const targetBucket = this.readRawEntry(runId, workspaceRoot);
    const existingCallIds = new Set(
      (targetBucket?.steps ?? []).map((s) => stepCallIdOf(s)).filter((id): id is string => Boolean(id)),
    );
    const mergedSteps: RunStepV1[] = [
      ...provisionalBucket.steps.filter((s) => {
        const cid = stepCallIdOf(s);
        return !cid || !existingCallIds.has(cid);
      }),
      ...(targetBucket?.steps ?? []),
    ]
      .slice(-MAX_STEPS_PER_RUN)
      .map((s, idx) => ({ ...s, position: idx + 1 }) as RunStepV1);

    const live = targetBucket?.summary.live ?? provisionalBucket.summary.live;
    const migrated = {
      steps: mergedSteps,
      summary: recomputeSummary(mergedSteps, live),
    };
    this.runSteps.set(scopedKey(workspaceRoot, runId), migrated);
    this.runSteps.delete(scopedKey(workspaceRoot, provisionalId));

    const targetRoot = this.deps.persistUiState && workspaceRoot ? this.resolveStorageRoot(workspaceRoot) : null;
    if (targetRoot !== null) {
      const migratedToDisk = this.rewriteRunFile(targetRoot, runId, mergedSteps);
      const oldName = safeRunStepFilename(provisionalId);
      if (migratedToDisk && oldName) {
        withPinnedRunStepsDir(targetRoot, { create: false }, (pinnedDir) => {
          const oldPath = path.join(pinnedDir, oldName);
          if (!isSymlinkIfExistsSync(oldPath)) {
            try {
              unlinkSync(oldPath);
            } catch {
              // 忽略临时文件清理异常。
            }
          }
        });
      }
    }
  }

  private rewriteRunFile(workspaceRoot: string, runId: string, steps: readonly RunStepV1[]): boolean {
    const fileName = safeRunStepFilename(runId);
    if (!fileName) return false;
    const ok = withPinnedRunStepsDir(workspaceRoot, { create: true }, (pinnedDir) => {
      const targetPath = path.join(pinnedDir, fileName);
      if (isSymlinkIfExistsSync(targetPath)) return false;
      const tmpPath = path.join(pinnedDir, `.tmp-${fileName}-${randomUUID()}`);
      const payload = steps.map((s) => JSON.stringify(s)).join('\n') + (steps.length > 0 ? '\n' : '');
      const fd = openSync(
        tmpPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      try {
        writeSync(fd, payload, undefined, 'utf8');
      } finally {
        closeSync(fd);
      }
      try {
        if (isSymlinkIfExistsSync(targetPath)) {
          unlinkSync(tmpPath);
          return false;
        }
        renameSync(tmpPath, targetPath);
        return true;
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // 忽略清理异常。
        }
        return false;
      }
    });
    return ok === true;
  }

  private appendRunStepFile(workspaceRoot: string, runId: string, step: RunStepV1): void {
    const fileName = safeRunStepFilename(runId);
    if (!fileName) return;
    withPinnedRunStepsDir(workspaceRoot, { create: true }, (pinnedDir) => {
      const targetPath = path.join(pinnedDir, fileName);
      if (isSymlinkIfExistsSync(targetPath)) return;
      const fd = openSync(
        targetPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | NOFOLLOW_FLAG,
        0o600,
      );
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return;
        writeSync(fd, JSON.stringify(step) + '\n', undefined, 'utf8');
      } finally {
        closeSync(fd);
      }
    });
  }

  recordRunStep(input: {
    runId?: string;
    sessionId?: string;
    step: DistributiveOmit<RunStepV1, 'position'> & { position?: number };
    workspaceRoot?: string;
    projectId?: string;
    live?: boolean;
  }): RunStepV1 | null {
    const wsRoot = input.workspaceRoot;
    const resolvedRunId =
      input.runId
      || (input.sessionId ? this.runIdBySession.get(scopedKey(wsRoot, input.sessionId)) : undefined)
      || (input.sessionId
        ? this.getRolesEpic()?.findNodeBySession(input.sessionId)?.node.attempts?.at(-1)?.runId
        : undefined)
      || (input.sessionId ? `session:${input.sessionId}` : undefined);
    if (!resolvedRunId) return null;

    if (input.sessionId && !resolvedRunId.startsWith('session:')) {
      this.bindSessionRun(input.sessionId, resolvedRunId, wsRoot);
    }

    const existing = this.readRawEntry(resolvedRunId, wsRoot);
    const nowIso = new Date().toISOString();
    const activeBucket: { steps: RunStepV1[]; summary: RunStepsSummaryV1 } = existing ?? {
      steps: [],
      summary: {
        startedAt: nowIso,
        lastAt: nowIso,
        live: input.live ?? true,
        reads: 0,
        changedFiles: { definite: 0, possible: 0, possiblyIncomplete: false },
        commands: 0,
      },
    };
    const key = scopedKey(wsRoot, resolvedRunId);
    if (!existing) {
      this.runSteps.set(key, activeBucket);
    }

    const position = input.step.position ?? activeBucket.steps.length + 1;
    const step = sanitizeStepSecrets({ ...input.step, position } as RunStepV1);
    activeBucket.steps.push(step);
    let trimmed = false;
    if (activeBucket.steps.length > MAX_STEPS_PER_RUN) {
      activeBucket.steps.splice(0, activeBucket.steps.length - MAX_STEPS_PER_RUN);
      activeBucket.steps.forEach((s, idx) => {
        (s as { position: number }).position = idx + 1;
      });
      trimmed = true;
    }
    const live = input.live !== undefined ? input.live : activeBucket.summary.live;
    activeBucket.summary = recomputeSummary(activeBucket.steps, live);

    const targetRoot = this.deps.persistUiState && wsRoot ? this.resolveStorageRoot(wsRoot) : null;
    if (targetRoot !== null) {
      if (trimmed) {
        this.rewriteRunFile(targetRoot, resolvedRunId, activeBucket.steps);
      } else {
        this.appendRunStepFile(targetRoot, resolvedRunId, step);
      }
    }

    this.deps.emitChange?.(input.projectId ?? 'default', ['executions']);
    return step;
  }

  private readRawEntry(
    runId: string,
    workspaceRoot?: string,
  ): { steps: RunStepV1[]; summary: RunStepsSummaryV1 } | null {
    const key = scopedKey(workspaceRoot, runId);
    const cached = this.runSteps.get(key);
    if (cached) return cached;
    if (!workspaceRoot) {
      // 仅当调用方未传入工作区路径且同 runId 在内存缓存中唯一命中时返回，多工作区同名 runId 一律拒绝串读。
      let matched: { steps: RunStepV1[]; summary: RunStepsSummaryV1 } | null = null;
      for (const [k, v] of this.runSteps.entries()) {
        if (k.endsWith(`\0${runId}`)) {
          if (matched !== null) return null;
          matched = v;
        }
      }
      return matched;
    }
    const fileName = safeRunStepFilename(runId);
    if (!fileName) return null;
    const targetRoot = this.resolveStorageRoot(workspaceRoot);
    if (targetRoot === null) return null;
    const raw = withPinnedRunStepsDir(targetRoot, { create: false }, (pinnedDir) => {
      const targetPath = path.join(pinnedDir, fileName);
      if (isSymlinkIfExistsSync(targetPath)) return null;
      const fd = openSync(targetPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return null;
        return readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    });
    if (typeof raw !== 'string') return null;

    const steps: RunStepV1[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<RunStepV1>;
        if (parsed && typeof parsed.kind === 'string' && ('startedAt' in parsed || 'at' in parsed)) {
          steps.push(sanitizeStepSecrets(parsed as RunStepV1));
        }
      } catch {
        // 跳过异常中断造成的损坏行，保留其余有效步骤前缀。
      }
    }
    if (steps.length === 0) return null;
    const bounded = steps.slice(-MAX_STEPS_PER_RUN).map((s, idx) => ({ ...s, position: idx + 1 }) as RunStepV1);
    const hydrated = { steps: bounded, summary: recomputeSummary(bounded, false) };
    this.runSteps.set(key, hydrated);
    return hydrated;
  }

  getEntry(
    runId: string,
    workspaceRoot?: string,
    sessionId?: string,
  ): { steps: RunStepV1[]; summary: RunStepsSummaryV1 } | null {
    if (sessionId && !runId.startsWith('session:')) {
      this.bindSessionRun(sessionId, runId, workspaceRoot);
    }
    return this.readRawEntry(runId, workspaceRoot);
  }
}
