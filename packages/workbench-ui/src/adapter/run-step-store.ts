/**
 * `@dsh-workbench/workbench-ui` 运行期执行步骤记录与 `.workbench/local/run-steps/` JSONL 持久化存储。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { RolesEpicService } from '@dsh-workbench/roles-epic';
import type { ChangeKind } from '../contracts/host-http.js';
import type { RunStepsSummaryV1, RunStepV1 } from '../contracts/run-steps.js';
import type { DistributiveOmit } from './shared.js';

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

  recordRunStep(input: {
    runId?: string;
    sessionId?: string;
    step: DistributiveOmit<RunStepV1, 'position'> & { position?: number };
    workspaceRoot?: string;
    projectId?: string;
    live?: boolean;
  }): RunStepV1 | null {
    const resolvedRunId =
      input.runId
      || (input.sessionId ? this.runIdBySession.get(input.sessionId) : undefined)
      || (input.sessionId && this.deps.rolesEpic
        ? this.deps.rolesEpic.findNodeBySession(input.sessionId)?.node.attempts?.at(-1)?.runId
        : undefined)
      || (input.sessionId ? `session:${input.sessionId}` : undefined);
    if (!resolvedRunId) return null;
    if (input.runId && input.sessionId) {
      this.runIdBySession.set(input.sessionId, input.runId);
    }

    const wsRoot = input.workspaceRoot;
    const nowIso = new Date().toISOString();
    const existing = this.getEntry(resolvedRunId, wsRoot);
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
    if (!existing) {
      this.runSteps.set(resolvedRunId, activeBucket);
    }

    const position = input.step.position ?? activeBucket.steps.length + 1;
    const step = { ...input.step, position } as RunStepV1;
    activeBucket.steps.push(step);
    activeBucket.summary.lastAt = 'startedAt' in step ? step.startedAt : step.at;
    if (input.live !== undefined) activeBucket.summary.live = input.live;
    if (step.kind === 'read' && step.status === 'done') activeBucket.summary.reads += 1;
    if (step.kind === 'edit' && step.status === 'done') {
      activeBucket.summary.changedFiles.definite += 1;
    }
    if (step.kind === 'command') activeBucket.summary.commands += 1;

    if (this.deps.persistUiState && wsRoot) {
      try {
        const safe = resolvedRunId.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const dir = path.join(path.resolve(wsRoot), '.workbench', 'local', 'run-steps');
        mkdirSync(dir, { recursive: true });
        appendFileSync(path.join(dir, `${safe}.jsonl`), JSON.stringify(step) + '\n', 'utf8');
      } catch {
        // 忽略只读环境持久化失败。
      }
    }

    this.deps.emitChange(input.projectId ?? 'default', ['executions']);
    return step;
  }

  getEntry(
    runId: string,
    workspaceRoot?: string,
  ): { steps: RunStepV1[]; summary: RunStepsSummaryV1 } | null {
    const cached = this.runSteps.get(runId);
    if (cached) return cached;
    if (!workspaceRoot) return null;
    try {
      const safe = runId.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const file = path.join(path.resolve(workspaceRoot), '.workbench', 'local', 'run-steps', `${safe}.jsonl`);
      if (!existsSync(file)) return null;
      const raw = readFileSync(file, 'utf8');
      const steps: RunStepV1[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        steps.push(JSON.parse(line) as RunStepV1);
      }
      if (steps.length === 0) return null;
      const firstTs = 'startedAt' in steps[0]! ? steps[0]!.startedAt : steps[0]!.at;
      const lastStep = steps[steps.length - 1]!;
      const lastTs = 'startedAt' in lastStep ? lastStep.startedAt : lastStep.at;
      const summary: RunStepsSummaryV1 = {
        startedAt: firstTs,
        lastAt: lastTs,
        live: false,
        reads: steps.filter((s) => s.kind === 'read' && s.status === 'done').length,
        changedFiles: {
          definite: steps.filter((s) => s.kind === 'edit' && s.status === 'done').length,
          possible: 0,
          possiblyIncomplete: false,
        },
        commands: steps.filter((s) => s.kind === 'command').length,
      };
      const hydrated = { steps, summary };
      this.runSteps.set(runId, hydrated);
      return hydrated;
    } catch {
      return null;
    }
  }

}
