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
