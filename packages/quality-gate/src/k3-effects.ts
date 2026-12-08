export type UnknownCallKind = 'read_only' | 'platform' | 'file_edit' | 'process';
export type K3Effects = 'none' | 'changed' | 'unknown';

export interface UnknownCallKindEntry {
  readonly toolName: string;
  readonly kind: UnknownCallKind;
  readonly contained: boolean;
}

export interface RunActivityFactsLike {
  readonly status: 'counted' | 'unknown';
  readonly window?: {
    readonly turnTerminal?: boolean;
    readonly unresolvedCalls?: number;
  };
  readonly changedFiles?: {
    readonly definite?: readonly string[];
    readonly possible?: readonly string[];
    readonly definiteOmitted?: number;
    readonly possibleOmitted?: number;
    readonly possiblyIncomplete?: boolean;
  };
  readonly changedLines?: {
    readonly added?: number;
    readonly deleted?: number;
  };
}

export type WitnessVerdictState = 'present' | 'absent' | 'unknown';

export interface WitnessPathVerdict {
  readonly path: string;
  readonly state: WitnessVerdictState;
}

export interface WitnessCheckInput {
  readonly run: { readonly state: 'applicable' | 'not_applicable' | 'unknown' };
  readonly report: { readonly state: WitnessVerdictState };
  readonly reads: { readonly state: 'known'; readonly paths: readonly string[] } | { readonly state: 'unknown' };
  readonly paths: readonly WitnessPathVerdict[];
  readonly source: 'matched' | 'not_matched' | 'unknown';
  readonly effects: K3Effects;
}

export interface WitnessCheckResult {
  readonly outcome: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  readonly incompleteCause: 'source_not_matched' | null;
  readonly missingPaths: string[];
}

/**
 * K3 tool-kind table adapted from `refs/coding-platform/src/core/work-graph/state/unknown-call-kinds.ts`
 * with DSH & Workbench tool names (`read`, `glob`, `grep`, `code_symbols`, `workspace_diff`,
 * `graph_look`, `graph_find`, `note_record`, `edit`, `write`, `bash`, `pwsh`).
 */
export const UNKNOWN_CALL_KIND_TABLE: readonly UnknownCallKindEntry[] = Object.freeze([
  // Row 1: DSH & Workbench read-only inspection tools.
  ...[
    'read',
    'glob',
    'grep',
    'read_image',
    'list_dir',
    'web_search',
    'web_fetch',
    'job_output',
    'job_list',
    'code_symbols',
    'workspace_diff',
    'graph_look',
    'graph_find',
    'graph_lint',
    'check',
    'list_files',
    'search',
    'symbols',
    'code_index',
    'project_source',
    'python_index',
    'cpp_index',
    'source_excerpt',
    'read_source',
    'read_material',
    'look_graph',
    'find_graph',
    'run_readonly_command',
  ].map(toolName => ({ toolName, kind: 'read_only' as const, contained: true })),
  // Row 2: Platform / Workbench record-keeping & orchestrator coordination tools.
  ...[
    'note_record',
    'graph_maintain',
    'skill',
    'todo_write',
    'job_kill',
    'orchestrator_read',
    'orchestrator_ack',
    'orchestrator_thread_unrelated',
    'orchestrator_thread_follow',
    'orchestrator_trigger_handback',
    'orchestrator_report',
    'record_note',
    'send_session_message',
    'respond_session_message',
    'dispatch_task',
    'hold_claim',
    'release_hold',
    'request_stop',
    'notify_person',
    'ask_person',
  ].map(toolName => ({ toolName, kind: 'platform' as const, contained: true })),
  // Row 3: Workspace file-edit tools.
  ...['edit', 'write', 'patch'].map(toolName => ({ toolName, kind: 'file_edit' as const, contained: true })),
  // Row 4: Subprocess execution tools.
  ...['bash', 'pwsh', 'shell'].map(toolName => ({ toolName, kind: 'process' as const, contained: true })),
]);

export function kernelToolNameOf(authorizedName: string): string {
  return authorizedName === 'write' ? 'edit' : authorizedName;
}

/**
 * Unknown tool names default to `'process'` (most dangerous side-effect class).
 */
export function unknownCallKindOf(toolName: string): UnknownCallKind {
  return UNKNOWN_CALL_KIND_TABLE.find(entry => entry.toolName === toolName)?.kind ?? 'process';
}

/**
 * Only tools listed in `UNKNOWN_CALL_KIND_TABLE` are proven to stop together with the Host process.
 */
export function containedByHostStop(toolName: string): boolean {
  return UNKNOWN_CALL_KIND_TABLE.find(entry => entry.toolName === toolName)?.contained ?? false;
}

/**
 * Pure trivalent side-effect classification (`changed` precedes `unknown`).
 */
export function effectsOf(facts: RunActivityFactsLike): K3Effects {
  if (facts.status === 'unknown') return 'unknown';
  if (
    (facts.changedFiles?.definiteOmitted ?? 0) > 0
    || (facts.changedFiles?.definite?.length ?? 0) > 0
    || (facts.changedLines?.added ?? 0) > 0
    || (facts.changedLines?.deleted ?? 0) > 0
  ) {
    return 'changed';
  }
  if (
    (facts.changedFiles?.possible?.length ?? 0) > 0
    || (facts.changedFiles?.possibleOmitted ?? 0) > 0
    || facts.changedFiles?.possiblyIncomplete === true
    || facts.window?.turnTerminal !== true
    || (facts.window?.unresolvedCalls ?? 0) > 0
  ) {
    return 'unknown';
  }
  return 'none';
}

/**
 * Pure witness verdict adapted from `refs/coding-platform/src/core/work-graph/state/witness-check.ts`.
 */
export function runWitnessCheck(input: WitnessCheckInput): WitnessCheckResult {
  const knownFailure =
    input.report.state === 'absent'
    || (input.reads.state === 'known' && input.reads.paths.length === 0)
    || input.paths.some(verdict => verdict.state === 'absent')
    || input.effects === 'changed';
  const hasGap =
    input.run.state !== 'applicable'
    || input.report.state === 'unknown'
    || input.reads.state === 'unknown'
    || input.paths.some(verdict => verdict.state === 'unknown')
    || input.source !== 'matched'
    || input.effects === 'unknown';
  const outcome = knownFailure ? 'FAIL' : hasGap ? 'INCONCLUSIVE' : 'PASS';
  return {
    outcome,
    incompleteCause:
      outcome === 'INCONCLUSIVE' && input.run.state === 'applicable' && input.source !== 'matched'
        ? 'source_not_matched'
        : null,
    missingPaths: input.paths.filter(verdict => verdict.state === 'absent').map(verdict => verdict.path),
  };
}

interface AgentK3WindowState {
  pending: Map<string, string>;
  anonymousQueues: Map<string, string[]>;
  cleanPairedCount: number;
  unresolvedOrError: number;
  uncoveredCount: number;
  seq: number;
}

/** 按 Agent 窗口配对 `tools/pre-execute` 与 `tools/result` 的 K3 活动采集器。 */
export interface AgentK3Tracker {
  recordPreExecute(agentId: string, toolName: string, callId?: string | null): string;
  cancelPreExecute(agentId: string, callKey: string, toolName: string): void;
  recordToolResult(
    agentId: string,
    toolName: string,
    options?: { callId?: string | null; isError?: boolean; containedError?: boolean },
  ): void;
  snapshot(agentId: string): RunActivityFactsLike;
  rotateWindow(agentId: string): void;
  clear(): void;
}

function getOrCreateWindow(windows: Map<string, AgentK3WindowState>, agentId: string): AgentK3WindowState {
  let state = windows.get(agentId);
  if (!state) {
    state = {
      pending: new Map(),
      anonymousQueues: new Map(),
      cleanPairedCount: 0,
      unresolvedOrError: 0,
      uncoveredCount: 0,
      seq: 0,
    };
    windows.set(agentId, state);
  }
  return state;
}

/**
 * 创建内存态 Per-Agent K3 采集器：
 * - 冷启动空窗口、未配对 pending 调用、报错调用或未纳入 containment 表的工具均输出 `status: 'unknown'`；
 * - 仅当当前窗口内存在已观测调用且全部安全配对完成时输出 `status: 'counted'`。
 */
export function createAgentK3Tracker(): AgentK3Tracker {
  const windows = new Map<string, AgentK3WindowState>();

  return {
    recordPreExecute(agentId, toolName, callId) {
      const state = getOrCreateWindow(windows, agentId);
      const explicit = typeof callId === 'string' && callId.trim().length > 0 ? callId.trim() : null;
      if (explicit) {
        const key = `id:${explicit}`;
        state.pending.set(key, toolName);
        return key;
      }
      state.seq += 1;
      const key = `anon:${toolName}#${state.seq}`;
      state.pending.set(key, toolName);
      const q = state.anonymousQueues.get(toolName) ?? [];
      q.push(key);
      state.anonymousQueues.set(toolName, q);
      return key;
    },

    cancelPreExecute(agentId, callKey, toolName) {
      const state = windows.get(agentId);
      if (!state) return;
      state.pending.delete(callKey);
      const q = state.anonymousQueues.get(toolName);
      if (q) {
        const idx = q.lastIndexOf(callKey);
        if (idx >= 0) q.splice(idx, 1);
      }
    },

    recordToolResult(agentId, toolName, options = {}) {
      const state = getOrCreateWindow(windows, agentId);
      const explicit =
        typeof options.callId === 'string' && options.callId.trim().length > 0
          ? options.callId.trim()
          : null;

      let matchedKey: string | null = null;
      if (explicit) {
        const candidate = `id:${explicit}`;
        if (state.pending.has(candidate)) {
          matchedKey = candidate;
        }
      } else {
        const q = state.anonymousQueues.get(toolName);
        if (q && q.length > 0) {
          matchedKey = q.shift() ?? null;
        }
      }

      if (!matchedKey || !state.pending.has(matchedKey)) {
        // 出现无前置 pre-execute 的孤儿 result，无法证明副作用边界，记为 unresolved。
        state.unresolvedOrError += 1;
        return;
      }

      state.pending.delete(matchedKey);
      if (!containedByHostStop(toolName)) {
        state.uncoveredCount += 1;
        return;
      }
      if (options.isError) {
        const callKind = unknownCallKindOf(toolName);
        // 只读工具（文件不存在、grep 0 命中等）与受控只读/测试命令的常规非零退出不会产生未知外部副作用；
        // 有状态平台写工具（如 note_record rejected）与写文件/进程错误仍保持 fail-closed。
        if (callKind === 'read_only' || options.containedError === true) {
          state.cleanPairedCount += 1;
          return;
        }
        state.unresolvedOrError += 1;
        return;
      }
      state.cleanPairedCount += 1;
    },

    snapshot(agentId) {
      const state = windows.get(agentId);
      if (!state) {
        // 冷启动空窗口不得默认按 none 放行，必须保留 unknown 供上层识别。
        return {
          status: 'unknown',
          window: { turnTerminal: false, unresolvedCalls: 0 },
        };
      }
      const badCount = state.pending.size + state.unresolvedOrError + state.uncoveredCount;
      if (badCount > 0 || state.cleanPairedCount === 0) {
        return {
          status: 'unknown',
          window: { turnTerminal: false, unresolvedCalls: badCount },
        };
      }
      return {
        status: 'counted',
        window: { turnTerminal: true, unresolvedCalls: 0 },
        changedFiles: { definite: [], possible: [], definiteOmitted: 0, possibleOmitted: 0 },
        changedLines: { added: 0, deleted: 0 },
      };
    },

    rotateWindow(agentId) {
      windows.delete(agentId);
    },

    clear() {
      windows.clear();
    },
  };
}
