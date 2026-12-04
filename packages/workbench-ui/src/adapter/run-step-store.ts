/**
 * `@dsh-workbench/workbench-ui` 运行期执行步骤记录与 `.workbench/local/run-steps/` JSONL 持久化存储。
 * - 按 `(workspaceRoot, runId)` 隔离内存索引，防止多工作区串号；
 * - 支持将早于 attempt 登记的 `session:<sessionId>` 临时步骤自动迁移至正式 `runId`；
 * - 落盘前执行密钥脱敏、严格目录边界校验与单 run 步数上限裁剪，读取时逐行容错跳过损坏尾部。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { RolesEpicService } from '@dsh-workbench/roles-epic';
import type { ChangeKind } from '../contracts/host-http.js';
import type { RunStepsSummaryV1, RunStepV1 } from '../contracts/run-steps.js';
import { redactSecretText } from '../trace-exporter.js';
import type { DistributiveOmit } from './shared.js';

const MAX_STEPS_PER_RUN = 500;

function scopeRootKey(workspaceRoot?: string): string {
  return workspaceRoot ? path.resolve(workspaceRoot) : '';
}

function scopedKey(workspaceRoot: string | undefined, id: string): string {
  return `${scopeRootKey(workspaceRoot)}\0${id}`;
}

function stepCallIdOf(step: Partial<RunStepV1> | RunStepV1): string | undefined {
  return 'callId' in step && typeof step.callId === 'string' ? step.callId : undefined;
}

function resolveSafeRunStepFile(workspaceRoot: string, runId: string): string | null {
  const safe = runId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+$/, 'run');
  if (!safe || safe === '.' || safe === '..') return null;
  const dir = path.resolve(workspaceRoot, '.workbench', 'local', 'run-steps');
  const file = path.resolve(dir, `${safe}.jsonl`);
  if (!file.startsWith(dir + path.sep)) return null;
  return file;
}

function sanitizeStepSecrets(step: RunStepV1): RunStepV1 {
  const cloned: Record<string, unknown> = { ...step };
  if (typeof cloned['error'] === 'string') {
    cloned['error'] = redactSecretText(cloned['error']);
  }
  if (cloned['kind'] === 'command' && cloned['command'] && typeof cloned['command'] === 'object') {
    const cmd = cloned['command'] as { text?: unknown; truncated?: unknown };
    if (typeof cmd.text === 'string') {
      cloned['command'] = { text: redactSecretText(cmd.text), truncated: Boolean(cmd.truncated) };
    }
  }
  if (cloned['kind'] === 'tool' && cloned['target'] && typeof cloned['target'] === 'object') {
    const target = cloned['target'] as { text?: unknown; truncated?: unknown };
    if (typeof target.text === 'string') {
      cloned['target'] = { text: redactSecretText(target.text), truncated: Boolean(target.truncated) };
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
      persistUiState: boolean;
      rolesEpic?: RolesEpicService;
      emitChange: (projectId: string, kinds: readonly ChangeKind[]) => void;
    },
  ) {}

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

    if (this.deps.persistUiState && workspaceRoot) {
      this.rewriteRunFile(workspaceRoot, runId, mergedSteps);
      const oldFile = resolveSafeRunStepFile(workspaceRoot, provisionalId);
      if (oldFile && existsSync(oldFile)) {
        try {
          unlinkSync(oldFile);
        } catch {
          // 忽略临时文件清理异常。
        }
      }
    }
  }

  private rewriteRunFile(workspaceRoot: string, runId: string, steps: readonly RunStepV1[]): void {
    const file = resolveSafeRunStepFile(workspaceRoot, runId);
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const payload = steps.map((s) => JSON.stringify(s)).join('\n') + (steps.length > 0 ? '\n' : '');
      writeFileSync(file, payload, 'utf8');
    } catch {
      // 忽略只读环境持久化失败。
    }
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
      || (input.sessionId && this.deps.rolesEpic
        ? this.deps.rolesEpic.findNodeBySession(input.sessionId)?.node.attempts?.at(-1)?.runId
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

    if (this.deps.persistUiState && wsRoot) {
      if (trimmed) {
        this.rewriteRunFile(wsRoot, resolvedRunId, activeBucket.steps);
      } else {
        const file = resolveSafeRunStepFile(wsRoot, resolvedRunId);
        if (file) {
          try {
            mkdirSync(path.dirname(file), { recursive: true });
            appendFileSync(file, JSON.stringify(step) + '\n', 'utf8');
          } catch {
            // 忽略只读环境持久化失败。
          }
        }
      }
    }

    this.deps.emitChange(input.projectId ?? 'default', ['executions']);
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
      // 仅当调用方未传入工作区路径时允许按同 runId 读取唯一匹配缓存，避免跨工作区污染。
      for (const [k, v] of this.runSteps.entries()) {
        if (k.endsWith(`\0${runId}`)) return v;
      }
      return null;
    }
    const file = resolveSafeRunStepFile(workspaceRoot, runId);
    if (!file || !existsSync(file)) return null;
    try {
      const raw = readFileSync(file, 'utf8');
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
    } catch {
      return null;
    }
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
